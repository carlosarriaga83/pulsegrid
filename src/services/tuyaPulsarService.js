import crypto from 'node:crypto';
import WebSocket from 'ws';
import env from '../config/env.js';
import tuyaService from './tuyaService.js';
import telemetryService from './telemetryService.js';
import automationEngine from './automationEngine.js';
import emailService from './emailService.js';
import { emitDeviceUpdate, emitTuyaError } from '../sockets/socketManager.js';
import logger from '../utils/logger.js';

const REGION_PULSAR_MAP = {
  'openapi.tuyaus.com': 'wss://mqe.tuyaus.com:8285/',
  'openapi-ueaz.tuyaus.com': 'wss://mqe.tuyaus.com:8285/',
  'openapi.tuyaeu.com': 'wss://mqe.tuyaeu.com:8285/',
  'openapi-weaz.tuyaeu.com': 'wss://mqe-weaz.tuyaeu.com:8285/',
  'openapi.tuyacn.com': 'wss://mqe.tuyacn.com:8285/',
  'openapi.tuyain.com': 'wss://mqe.tuyain.com:8285/',
};

const BASE_RECONNECT_MS = 2000;
const MAX_RECONNECT_MS = 60000;
const PING_INTERVAL_MS = 30000;
const PONG_TIMEOUT_MS = 15000;

let ws = null;
let isRunning = false;
let isConnected = false;
let reconnectAttempts = 0;
let reconnectTimer = null;
let pingTimer = null;
let pongTimer = null;
let activeUrl = null;
let messagesReceived = 0;
let lastMessageAt = null;
let lastConnectedAt = null;
let lastError = null;

function md5Hex(text) {
  return crypto.createHash('md5').update(String(text), 'utf8').digest('hex');
}

/**
 * Deriva la URL regional del broker Pulsar de Tuya a partir de TUYA_PULSAR_URL o TUYA_BASE_URL.
 */
function resolvePulsarBaseUrl(tuyaBaseUrl) {
  if (env.tuya.pulsarUrl) {
    return env.tuya.pulsarUrl.endsWith('/') ? env.tuya.pulsarUrl : `${env.tuya.pulsarUrl}/`;
  }
  try {
    const host = new URL(tuyaBaseUrl || 'https://openapi.tuyaus.com').hostname.toLowerCase();
    return REGION_PULSAR_MAP[host] || 'wss://mqe.tuyaus.com:8285/';
  } catch {
    return 'wss://mqe.tuyaus.com:8285/';
  }
}

/**
 * Construye la URL WebSocket v2 del consumidor Pulsar de Tuya.
 */
function buildConsumerUrl(baseUrl, accessId, pulsarEnv = 'prod') {
  const topic = pulsarEnv === 'test' ? 'event-test' : 'event';
  const cleanBase = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  return `${cleanBase}ws/v2/consumer/persistent/${accessId}/out/${topic}/${accessId}-sub?ackTimeoutMillis=3000&subscriptionType=Failover`;
}

/**
 * Genera la contraseña autenticada según especificación oficial de Tuya Pulsar WS:
 * md5(accessId + md5(accessSecret)).substring(8, 24)
 */
function buildPulsarPassword(accessId, accessSecret) {
  const inner = md5Hex(accessSecret);
  return md5Hex(`${accessId}${inner}`).substring(8, 24);
}

/**
 * Descifra el campo `data` del mensaje de Tuya Pulsar (soporta AES-128-GCM y AES-128-ECB).
 */
function decryptPayloadData(encryptedBase64, accessSecret, encryptModel = 'aes_ecb') {
  if (!encryptedBase64 || typeof encryptedBase64 !== 'string') return null;

  const key = Buffer.from(String(accessSecret).substring(8, 24), 'utf8');
  const mode = String(encryptModel || 'aes_ecb').toLowerCase();

  if (mode === 'aes_gcm') {
    const raw = Buffer.from(encryptedBase64, 'base64');
    const iv = raw.subarray(0, 12);
    const authTag = raw.subarray(raw.length - 16);
    const ciphertext = raw.subarray(12, raw.length - 16);
    const decipher = crypto.createDecipheriv('aes-128-gcm', key, iv);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    return JSON.parse(decrypted);
  }

  // Default: AES-128-ECB
  const decipher = crypto.createDecipheriv('aes-128-ecb', key, null);
  decipher.setAutoPadding(true);
  let decrypted = decipher.update(encryptedBase64, 'base64', 'utf8');
  decrypted += decipher.final('utf8');
  return JSON.parse(decrypted);
}

function clearTimers() {
  if (pingTimer) {
    clearInterval(pingTimer);
    pingTimer = null;
  }
  if (pongTimer) {
    clearTimeout(pongTimer);
    pongTimer = null;
  }
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function scheduleReconnect(reason) {
  if (!isRunning) return;
  if (reconnectTimer) return;

  const expDelay = Math.min(MAX_RECONNECT_MS, BASE_RECONNECT_MS * Math.pow(2, reconnectAttempts));
  const jitter = Math.round(expDelay * 0.2 * (Math.random() * 2 - 1));
  const delayMs = Math.max(1000, expDelay + jitter);
  reconnectAttempts += 1;

  logger.warn(`Tuya Pulsar reconectando en ${Math.round(delayMs / 1000)}s (intento #${reconnectAttempts})`, {
    reason,
  });

  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delayMs);
}

/**
 * Procesa un evento ya descifrado proveniente de Tuya Message Queue.
 */
async function handleDecryptedEvent(envelope, decoded) {
  if (!decoded || typeof decoded !== 'object') return;

  const protocol = Number(envelope?.protocol);
  const devId = decoded.devId || decoded.dev_id || decoded.deviceId;
  if (!devId) return;

  // Protocolo 4: statusReport / dataReport (cambios de DPs en tiempo real)
  if (protocol === 4 || Array.isArray(decoded.status) || decoded.bizCode === 'statusReport' || decoded.bizCode === 'dataReport') {
    const statusList = Array.isArray(decoded.status)
      ? decoded.status
      : Array.isArray(decoded.bizData?.properties)
        ? decoded.bizData.properties
        : [];

    if (statusList.length === 0) return;

    const patchResult = await tuyaService.applyRealtimeStatusPatch(devId, statusList);
    if (!patchResult?.device) return;

    const { device, changedCommands } = patchResult;

    // 1. Emitir al frontend al instante vía Socket.io
    emitDeviceUpdate(device);

    // 2. Registrar telemetría en MySQL (sin llamar a Tuya REST)
    if (changedCommands.length > 0) {
      telemetryService.recordCommandsTelemetry(device, changedCommands).catch((err) => {
        logger.warn(`Error guardando telemetría Pulsar de ${devId}`, { error: err.message });
      });
    }

    // 3. Evaluar inmediatamente reglas de automatización que dependan de este dispositivo
    automationEngine.evaluateRulesForDevice(devId).catch((err) => {
      logger.warn(`Error evaluando automatizaciones tras evento Pulsar de ${devId}`, { error: err.message });
    });

    return;
  }

  // Protocolo 20: eventos de conectividad del dispositivo (online / offline)
  if (protocol === 20 && (decoded.bizCode === 'online' || decoded.bizCode === 'offline')) {
    const isOnline = decoded.bizCode === 'online';
    const result = await tuyaService.applyRealtimeOnlineState(devId, isOnline);
    if (!result?.device) return;

    emitDeviceUpdate(result.device);

    if (result.wentOffline) {
      emailService.sendDeviceOfflineAlert(result.device).catch((err) => {
        logger.warn(`Error enviando alerta offline tras evento Pulsar para ${devId}`, { error: err.message });
      });
    }
  }
}

async function handleRawMessage(rawData) {
  let frame;
  try {
    frame = JSON.parse(rawData.toString('utf8'));
  } catch {
    return;
  }

  // ACK inmediato al broker Pulsar para confirmar recepción y evitar reenvíos duplicados
  if (frame.messageId && ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify({ messageId: frame.messageId }));
    } catch (ackErr) {
      logger.warn('Error enviando ACK a Tuya Pulsar', { error: ackErr.message });
    }
  }

  if (!frame.payload) return;

  try {
    const creds = tuyaService.getActiveCredentials();
    const envelope = JSON.parse(Buffer.from(frame.payload, 'base64').toString('utf8'));
    const encryptModel = frame.properties?.em || 'aes_ecb';
    const decoded = decryptPayloadData(envelope.data, creds.secretKey, encryptModel);

    messagesReceived += 1;
    lastMessageAt = new Date().toISOString();

    await handleDecryptedEvent(envelope, decoded);
  } catch (err) {
    logger.warn('No se pudo procesar mensaje de Tuya Pulsar', { error: err.message });
  }
}

function connect() {
  if (!isRunning) return;

  const creds = tuyaService.getActiveCredentials();
  if (!creds?.accessKey || !creds?.secretKey) {
    lastError = 'Credenciales Tuya (TUYA_ACCESS_ID / TUYA_ACCESS_SECRET) no configuradas';
    logger.warn('Tuya Pulsar en espera: faltan credenciales Tuya');
    return;
  }

  const baseUrl = resolvePulsarBaseUrl(creds.baseUrl);
  const url = buildConsumerUrl(baseUrl, creds.accessKey, env.tuya.pulsarEnv);
  activeUrl = baseUrl;

  const password = buildPulsarPassword(creds.accessKey, creds.secretKey);

  try {
    ws = new WebSocket(url, {
      headers: {
        username: creds.accessKey,
        password,
        Connection: 'Upgrade',
        Upgrade: 'websocket',
      },
      handshakeTimeout: 15000,
    });
  } catch (err) {
    lastError = err.message;
    scheduleReconnect(err.message);
    return;
  }

  ws.on('open', () => {
    isConnected = true;
    reconnectAttempts = 0;
    lastError = null;
    lastConnectedAt = new Date().toISOString();
    emitTuyaError(null);
    logger.info(`Tuya Pulsar conectado en tiempo real (${baseUrl} · env=${env.tuya.pulsarEnv})`);

    // Heartbeat ping/pong cada 30s para detectar conexiones zombis
    if (pingTimer) clearInterval(pingTimer);
    pingTimer = setInterval(() => {
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      try {
        ws.ping();
        if (pongTimer) clearTimeout(pongTimer);
        pongTimer = setTimeout(() => {
          logger.warn('Tuya Pulsar sin respuesta pong, reiniciando socket...');
          ws?.terminate();
        }, PONG_TIMEOUT_MS);
      } catch {
        ws?.terminate();
      }
    }, PING_INTERVAL_MS);
  });

  ws.on('pong', () => {
    if (pongTimer) {
      clearTimeout(pongTimer);
      pongTimer = null;
    }
  });

  ws.on('message', (data) => {
    handleRawMessage(data).catch((err) => {
      logger.warn('Error procesando frame de Tuya Pulsar', { error: err.message });
    });
  });

  ws.on('close', (code, reasonBuf) => {
    const reason = reasonBuf?.toString('utf8') || `code=${code}`;
    isConnected = false;
    clearTimers();
    ws = null;
    if (isRunning) {
      lastError = `Conexión Pulsar cerrada (${reason})`;
      scheduleReconnect(reason);
    }
  });

  ws.on('error', (err) => {
    isConnected = false;
    lastError = err.message;
    logger.warn('Error en WebSocket de Tuya Pulsar', { error: err.message });
    if (ws && ws.readyState !== WebSocket.CLOSED) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
  });
}

export function start() {
  if (!env.tuya.pulsarEnabled) {
    logger.info('Tuya Pulsar desactivado por configuración (ENABLE_TUYA_PULSAR=false)');
    return;
  }
  if (isRunning) return;
  isRunning = true;
  reconnectAttempts = 0;
  connect();
}

export async function stop() {
  isRunning = false;
  isConnected = false;
  clearTimers();
  if (ws) {
    try {
      ws.removeAllListeners();
      ws.close(1000, 'Server shutdown');
    } catch {
      // ignore
    }
    ws = null;
  }
  logger.info('Consumidor Tuya Pulsar detenido correctamente');
}

export async function restart() {
  await stop();
  start();
}

export function getStatus() {
  return {
    enabled: env.tuya.pulsarEnabled,
    running: isRunning,
    connected: isConnected,
    url: activeUrl,
    env: env.tuya.pulsarEnv,
    messagesReceived,
    lastMessageAt,
    lastConnectedAt,
    reconnectAttempts,
    lastError,
  };
}

export default {
  start,
  stop,
  restart,
  getStatus,
};
