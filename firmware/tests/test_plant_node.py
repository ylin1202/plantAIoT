"""Runs the firmware logic with stand-ins for the MicroPython modules. Not a hardware test.

Run from the project root: python -m unittest discover firmware/tests
"""
import calendar
import importlib
import json
import os
import sys
import time
import unittest
from unittest import mock

FIRMWARE = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'esp32_plant_node')
NOW = 1_798_718_400              # Unix time of the pretend day
EPOCH_2000 = calendar.timegm((2000, 1, 1, 0, 0, 0))


class FakeTime:
    """time module of the ESP32: counts from 2000 and starts at zero after power-on."""

    def __init__(self):
        self.now = 20

    def time(self):
        return self.now

    def sleep(self, sec):
        self.now += sec

    @staticmethod
    def gmtime(sec):
        return time.gmtime(sec + EPOCH_2000)


class PlantNodeTest(unittest.TestCase):

    def load(self, ntp_works=True):
        self.time = FakeTime()
        self.ntp = mock.Mock()
        self.ntp_works = ntp_works

        def settime():
            if not self.ntp_works:
                raise OSError('timeout')
            self.time.now = NOW - EPOCH_2000
        self.ntp.settime.side_effect = settime
        fakes = {name: mock.MagicMock() for name in ('dht', 'neopixel', 'machine', 'ssd1306', 'umqttsimple')}
        fakes.update(time=self.time, ntptime=self.ntp)
        with mock.patch.dict(sys.modules, fakes), mock.patch.object(sys, 'path', [FIRMWARE] + sys.path):
            sys.modules.pop('plant_node', None)
            self.config = importlib.import_module('config')
            self.module = importlib.import_module('plant_node')
            sys.modules.pop('plant_node', None)
        node = self.module.PlantNode()
        node.adc_soil.read.return_value = 2000
        node.adc_water.read_u16.return_value = 60000
        return node

    def test_timestamp_is_unix_milliseconds(self):
        self.assertEqual(self.load().read_telemetry()['timestamp'], NOW * 1000)

    def test_no_timestamp_until_the_clock_is_set(self):
        node = self.load(ntp_works=False)
        self.assertNotIn('timestamp', node.read_telemetry())
        self.ntp_works = True
        node._sync_clock()                    # too early to try again
        self.assertNotIn('timestamp', node.read_telemetry())
        self.time.now += 601
        node._sync_clock()
        self.assertIn('timestamp', node.read_telemetry())

    def test_setting_the_clock_keeps_the_watering_cooldown(self):
        node = self.load(ntp_works=False)
        self.time.now = 1000
        node.last_water_time = 900
        self.ntp_works = True
        node._sync_clock()
        self.assertEqual(self.time.time() - node.last_water_time, 100)

    def test_command_duration_is_limited(self):
        node = self.load()
        for requested, expected in ((5, 5), (3600, 10), (0, 1), (-4, 1)):
            with mock.patch.object(node, 'trigger_watering') as pump:
                node._on_mqtt_message(b't', json.dumps({"action": "PUMP_ON", "duration_sec": requested}).encode())
                pump.assert_called_once_with(duration_sec=expected)

    def test_analog_pins_are_on_adc1_and_not_shared(self):
        self.load()
        pins = {k: v for k, v in vars(self.config).items() if k.startswith('PIN_')}
        for name in ('PIN_SOIL_ADC', 'PIN_WATER_ADC', 'PIN_RAIN_ADC'):
            self.assertIn(pins[name], range(32, 40), name)
        self.assertEqual(len(set(pins.values())), len(pins), 'two devices use the same pin')


if __name__ == '__main__':
    unittest.main()
