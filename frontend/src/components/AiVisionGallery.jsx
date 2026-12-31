import io from 'socket.io-client';
import { useState, useEffect, useCallback } from 'react';
import { Camera, RefreshCw, CheckCircle2, AlertCircle, HelpCircle } from 'lucide-react';

const SOCKET_SERVER_URL = import.meta.env.VITE_SOCKET_SERVER_URL || 'http://localhost:5002';
const MINIO_ENDPOINT = import.meta.env.VITE_MINIO_ENDPOINT || 'http://localhost:9000';
const BUCKET_NAME = 'plant-images';

const placeholder = (text) => `data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="200"><rect width="300" height="200" fill="#1e293b"/>` +
  `<text x="150" y="105" fill="#94a3b8" font-family="sans-serif" font-size="14" text-anchor="middle">${text}</text></svg>`
)}`;

// Records saved by the previous 4-class model use the last two labels.
const UNHEALTHY_LABELS = ['Unhealthy', 'Diseased_or_Blight', 'Yellowing_or_Drying'];

// The camera always faces the plant, so Background means the photo itself needs checking.
const DISPLAY_TEXT = { Background: 'No plant detected, please check the camera or retake' };

const STATUS_STYLES = {
  healthy: { bg: 'rgba(34, 197, 94, 0.15)', border: 'rgba(34, 197, 94, 0.4)', color: '#4ade80', Icon: CheckCircle2 },
  unhealthy: { bg: 'rgba(239, 68, 68, 0.15)', border: 'rgba(239, 68, 68, 0.4)', color: '#fca5a5', Icon: AlertCircle },
  // Uncertain, Unknown and Background: no diagnosis, so no alarm colour.
  neutral: { bg: 'rgba(148, 163, 184, 0.15)', border: 'rgba(148, 163, 184, 0.4)', color: '#cbd5e1', Icon: HelpCircle },
};

const getStatusStyle = (diagnosis) => {
  if (diagnosis === 'Healthy') return STATUS_STYLES.healthy;
  if (UNHEALTHY_LABELS.includes(diagnosis)) return STATUS_STYLES.unhealthy;
  return STATUS_STYLES.neutral;
};

// Fetch recent AI diagnosis records from the backend API
const loadRecords = async (deviceId) => {
  const res = await fetch(`${SOCKET_SERVER_URL}/api/ai-analyses?device_id=${deviceId}&limit=3`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
};

export default function AiVisionGallery({ deviceId = 'esp32_plant_01' }) {
  const [records, setRecords] = useState([]);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(() => {
    loadRecords(deviceId)
      .then(setRecords)
      .catch((err) => console.error('Failed to load AI records:', err))
      .finally(() => setLoading(false));
  }, [deviceId]);

  useEffect(() => {
    refresh();

    // Results arrive as events. 'connect' also fires after an interruption, to load what was missed.
    const socket = io(SOCKET_SERVER_URL);
    socket.on('connect', refresh);
    socket.on('ai_diagnosis_result', refresh);
    return () => socket.disconnect();
  }, [refresh]);

  // Resolve full image URL with fallbacks for backend endpoints and MinIO S3 storage
  const getImageUrl = (item) => {
    if (!item) return placeholder('No data');

    // 1. Prefer fully qualified HTTP URL (constructed by Backend or Socket)
    const fullUrl = item.processed_image_url || item.raw_image_url || item.image_url;
    if (fullUrl && fullUrl.startsWith('http')) {
      return fullUrl;
    }

    // 2. Fallback to constructing URL with MinIO endpoint and bucket path
    const imgPath = item.processed_image_path || item.raw_image_path;
    if (imgPath) {
      if (imgPath.startsWith('http')) return imgPath;
      return `${MINIO_ENDPOINT}/${BUCKET_NAME}/${imgPath}`;
    }

    return placeholder('No image');
  };

  // Safely parse JSON detections array
  const parseDetections = (detectionsData) => {
    if (!detectionsData) return [];
    if (typeof detectionsData === 'string') {
      try {
        return JSON.parse(detectionsData);
      } catch {
        return [];
      }
    }
    return Array.isArray(detectionsData) ? detectionsData : [detectionsData];
  };

  if (loading) {
    return (
      <div style={{ backgroundColor: '#1e293b', padding: '24px', borderRadius: '12px', border: '1px solid #334155', color: '#94a3b8', marginTop: '32px' }}>
        Loading AI diagnostic records...
      </div>
    );
  }

  // Display only the latest 3 diagnostic records
  const displayRecords = records.slice(0, 3);

  return (
    <div style={{ backgroundColor: '#1e293b', padding: '24px', borderRadius: '12px', border: '1px solid #334155', marginTop: '32px' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '20px' }}>
        <h3 style={{ margin: 0, fontSize: '18px', color: '#f8fafc', display: 'flex', alignItems: 'center', gap: '10px' }}>
          <Camera size={22} color="#38bdf8" />
          Dual-Engine Multimodal Diagnostics
        </h3>
        <button 
          onClick={refresh}
          style={{ 
            display: 'flex', 
            alignItems: 'center', 
            gap: '6px', 
            backgroundColor: '#334155', 
            border: 'none', 
            color: '#f8fafc', 
            padding: '8px 14px', 
            borderRadius: '8px', 
            cursor: 'pointer',
            fontSize: '14px',
            fontWeight: '500'
          }}
        >
          <RefreshCw size={16} /> Refresh
        </button>
      </div>

      {displayRecords.length === 0 ? (
        <div style={{ color: '#94a3b8', textAlign: 'center', padding: '40px 0' }}>
          No AI diagnostic records available. Trigger the camera to start analysis.
        </div>
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: '20px' }}>
          {displayRecords.map((item) => {
            const imageUrl = getImageUrl(item);
            const detections = parseDetections(item.detections);
            const mainDetection = detections[0] || {};
            
            const diagResult = mainDetection.diagnosis || mainDetection.label || 'Unknown';
            const { Icon: StatusIcon, ...statusStyle } = getStatusStyle(diagResult);

            return (
              <div key={`${item.device_id}-${item.time}`} style={{ backgroundColor: '#0f172a', borderRadius: '10px', overflow: 'hidden', border: '1px solid #334155' }}>
                <div style={{ position: 'relative', width: '100%', height: '190px', backgroundColor: '#000' }}>
                  <img 
                    src={imageUrl} 
                    alt="AI Diagnostic"
                    style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                    onError={(e) => {
                      console.error("Image load failed:", imageUrl);
                      e.target.src = placeholder('Image could not be loaded');
                    }}
                  />
                  <span style={{ 
                    position: 'absolute', 
                    top: '10px', 
                    right: '10px', 
                    backgroundColor: 'rgba(15, 23, 42, 0.85)', 
                    color: '#e2e8f0', 
                    padding: '3px 8px', 
                    borderRadius: '6px', 
                    fontSize: '12px',
                    border: '1px solid #334155'
                  }}>
                    {new Date(item.time).toLocaleTimeString()}
                  </span>
                </div>

                <div style={{ padding: '14px' }}>
                  <div style={{ fontSize: '12px', color: '#64748b', marginBottom: '8px', display: 'flex', justifyContent: 'space-between' }}>
                    <span>Device: <span style={{ color: '#94a3b8' }}>{item.device_id || deviceId}</span></span>
                    {mainDetection.health_score == null
                      ? <span>Env Score: N/A</span>
                      : <span style={{ color: '#38bdf8', fontWeight: 'bold' }}>Env Score: {mainDetection.health_score}/5.0</span>}
                  </div>

                  <div style={{ fontSize: '14px', color: '#f8fafc' }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', marginTop: '6px' }}>
                      <span style={{ color: '#94a3b8', fontSize: '13px' }}>Diagnosis:</span>
                      <span style={{ 
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '4px',
                        backgroundColor: statusStyle.bg,
                        border: `1px solid ${statusStyle.border}`,
                        color: statusStyle.color,
                        padding: '3px 8px', 
                        borderRadius: '6px', 
                        fontSize: '12px', 
                        fontWeight: '600' 
                      }}>
                        <StatusIcon size={12} style={{ flexShrink: 0 }} />
                        {DISPLAY_TEXT[diagResult] || diagResult}
                      </span>
                    </div>

                    {mainDetection.action_required === 'INSPECT_PLANT' && (
                      <div style={{ marginTop: '8px', fontSize: '12px', color: '#fbbf24', backgroundColor: 'rgba(251, 191, 36, 0.1)', padding: '4px 8px', borderRadius: '4px', border: '1px dashed rgba(251, 191, 36, 0.3)' }}>
                        Recommended Action: <strong>Inspect plant</strong>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}