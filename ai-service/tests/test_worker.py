"""Queue behaviour with a real, private redis-server. Run from ai-service/: python -m unittest discover tests"""
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import time
import unittest
from unittest import mock

import redis

SERVICE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, SERVICE_DIR)
import worker as w

RESULT = {"diagnosis": "Healthy", "health_score": 4.0, "action_required": "NORMAL"}


def make_worker(port):
    """A worker without models, MinIO, database or Telegram."""
    with mock.patch.object(w, 'PlantAIEngine'), mock.patch.object(w.PlantAIWorker, '_init_minio'), \
            mock.patch.dict(os.environ, {'REDIS_HOST': '127.0.0.1', 'REDIS_PORT': str(port)}):
        worker = w.PlantAIWorker()
    worker.bot_token = worker.chat_id = None
    return worker


def job(name='a.jpg'):
    return json.dumps({"data": {"device_id": "d1", "image_name": name}}).encode()


class ReportTest(unittest.TestCase):
    def report(self, score):
        """Run one task and return the Telegram caption, the saved result and the broadcast."""
        worker = make_worker(1)
        worker.redis_client = mock.Mock()
        worker.ai_engine.predict.return_value = {**RESULT, "health_score": score}
        with mock.patch.object(worker, 'fetch_latest_telemetry', return_value=(50.0, 24.0, 65.0)), \
                mock.patch.object(worker, 'save_analysis_to_db') as save, \
                mock.patch.object(worker, 'send_telegram_photo') as send:
            worker.process_task(job().decode())
        return send.call_args.args[1], save.call_args.args[3], json.loads(worker.redis_client.publish.call_args.args[1])

    def test_missing_score_is_not_replaced_by_a_number(self):
        caption, saved, broadcast = self.report(None)
        self.assertIn('Health Score: *N/A*', caption)
        self.assertIsNone(saved['health_score'])
        self.assertIsNone(broadcast['health_score'])
        self.assertIn('Health Score: *4.0 / 5.0*', self.report(4.0)[0])


@unittest.skipUnless(shutil.which('redis-server'), 'needs redis-server')
class QueueTest(unittest.TestCase):

    @classmethod
    def setUpClass(cls):
        with socket.socket() as s:
            s.bind(('127.0.0.1', 0))
            cls.port = s.getsockname()[1]
        cls.server = subprocess.Popen(['redis-server', '--port', str(cls.port), '--bind', '127.0.0.1', '--save', ''],
                                      stdout=subprocess.DEVNULL)
        cls.redis = redis.Redis(port=cls.port)
        for _ in range(100):
            try:
                cls.redis.ping()
                break
            except redis.exceptions.ConnectionError:
                time.sleep(0.05)

    @classmethod
    def tearDownClass(cls):
        cls.redis.close()
        cls.server.terminate()
        cls.server.wait()

    def setUp(self):
        self.redis.flushall()
        self.worker = make_worker(self.port)
        self.addCleanup(self.worker.redis_client.close)
        sleep = mock.patch.object(w.time, 'sleep')
        self.sleep = sleep.start()
        self.addCleanup(sleep.stop)

    def lists(self):
        return [self.redis.lrange(k, 0, -1) for k in (w.QUEUE, w.PROCESSING, w.DEAD)]

    def run_all(self):
        while (task := self.worker.take(timeout=0.1)) is not None:
            self.worker.handle(task)

    def test_success_removes_the_task(self):
        self.redis.rpush(w.QUEUE, job())
        self.redis.rpush('aiVisionQueue', job('old_queue.jpg'))
        self.worker.process_task = mock.Mock()
        self.run_all()
        self.assertEqual(self.worker.process_task.call_count, 2)
        self.assertEqual(self.lists(), [[], [], []])
        self.assertFalse(self.redis.exists(w.ATTEMPTS))

    def test_task_is_in_processing_while_it_runs(self):
        self.redis.rpush(w.QUEUE, job())
        self.worker.process_task = lambda *a: self.assertEqual(self.lists(), [[], [job()], []])
        self.run_all()

    def test_failure_is_retried(self):
        self.redis.rpush(w.QUEUE, job())
        self.worker.process_task = mock.Mock(side_effect=[OSError('MinIO is down'), None])
        self.run_all()
        self.assertEqual([c.args[1] for c in self.worker.process_task.call_args_list], [1, 2])
        self.sleep.assert_called_once_with(w.RETRY_DELAYS_SEC[0])
        self.assertEqual(self.lists(), [[], [], []])

    def test_repeated_failure_goes_to_dead_letter_and_the_next_task_runs(self):
        self.redis.rpush(w.QUEUE, job('bad.jpg'), job('good.jpg'))
        done = []

        def process(raw, attempt):
            if 'bad' in raw:
                raise OSError('no such image')
            done.append(raw)
        self.worker.process_task = process
        self.run_all()
        self.assertEqual(len(done), 1)
        self.assertEqual(self.lists(), [[], [], [job('bad.jpg')]])
        reason = json.loads(self.redis.hvals(w.DEAD_REASONS)[0])
        self.assertIn('no such image', reason['error'])
        self.assertFalse(self.redis.exists(w.ATTEMPTS))   # a replayed task starts again at attempt 1

    def test_invalid_task_is_not_retried(self):
        for raw in (b'not json', b'[]', b'{"data": {}}', b'\xff\xfe'):
            self.redis.rpush(w.QUEUE, raw)
        self.run_all()
        self.assertEqual(len(self.lists()[2]), 4)
        self.sleep.assert_not_called()

    def test_kill_during_processing_loses_nothing(self):
        self.redis.rpush(w.QUEUE, job('1.jpg'), job('2.jpg'))
        code = ("import sys, time; sys.path[:0] = ['tests', '.']\n"
                "import test_worker as t\n"
                f"x = t.make_worker({self.port}); x.process_task = lambda *a: time.sleep(60); x.start()")
        for n in range(1, w.MAX_ATTEMPTS + 1):   # the same task stops the worker every time
            p = subprocess.Popen([sys.executable, '-c', code], cwd=SERVICE_DIR, stdout=subprocess.DEVNULL)
            deadline = time.monotonic() + 30
            while self.redis.hvals(w.ATTEMPTS) != [str(n).encode()] and time.monotonic() < deadline:
                time.monotonic()
            p.send_signal(signal.SIGKILL)
            p.wait()
            self.assertEqual(self.lists(), [[job('2.jpg')], [job('1.jpg')], []], f'after crash {n}')
        self.worker.process_task = mock.Mock()
        self.worker.recover()
        self.assertEqual(self.lists()[0], [job('1.jpg'), job('2.jpg')])
        self.run_all()
        self.worker.process_task.assert_called_once()   # 2.jpg; 1.jpg is given up
        self.assertEqual(self.lists(), [[], [], [job('1.jpg')]])


class ProcessTaskTest(unittest.TestCase):

    def setUp(self):
        self.worker = make_worker(1)
        self.worker.ai_engine.predict.return_value = RESULT
        self.worker.fetch_latest_telemetry = lambda device: (50.0, 25.0, 60.0)
        self.worker.notify_backend_socket = mock.Mock()
        self.cur = mock.MagicMock()
        self.conn = mock.MagicMock()
        self.conn.__enter__.return_value = self.conn
        self.conn.__exit__.return_value = False
        self.conn.cursor.return_value.__enter__.return_value = self.cur
        self.conn.cursor.return_value.__exit__.return_value = False
        self.worker.get_db_connection = lambda: self.conn

    def test_download_and_database_errors_are_raised(self):
        self.worker.minio_client.fget_object.side_effect = OSError('MinIO is down')
        with self.assertRaises(OSError):
            self.worker.process_task(job().decode())
        self.worker.minio_client.fget_object.side_effect = None
        self.cur.execute.side_effect = RuntimeError('database is down')
        with self.assertRaises(RuntimeError):
            self.worker.process_task(job().decode())
        self.worker.notify_backend_socket.assert_not_called()

    def test_retry_does_not_save_a_second_row(self):
        self.cur.fetchone.return_value = (1,)
        self.worker.process_task(job().decode(), attempt=2)
        self.assertFalse([c for c in self.cur.execute.call_args_list if 'INSERT' in c.args[0]])
        self.worker.process_task(job().decode(), attempt=1)
        self.assertEqual(len([c for c in self.cur.execute.call_args_list if 'INSERT' in c.args[0]]), 1)


class ApiTest(unittest.TestCase):

    def test_api_does_not_read_the_queue(self):
        code = ("import sys, threading, main\n"
                "assert 'worker' not in sys.modules and 'redis' not in sys.modules\n"
                "assert '/api/v1/predict' in main.app.openapi()['paths']")
        subprocess.run([sys.executable, '-c', code], cwd=SERVICE_DIR, check=True, stdout=subprocess.DEVNULL)


if __name__ == '__main__':
    unittest.main()
