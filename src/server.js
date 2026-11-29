import http from 'node:http';
import app from './app.js';
import env from './config/env.js';
import { testConnection, closePool } from './config/db.js';
import tuyaService from './services/tuyaService.js';
import tuyaPulsarService from './services/tuyaPulsarService.js';
import mysaService from './services/mysaService.js';
import automationEngine from './services/automationEngine.js';
import emailService from './services/emailService.js';
import telemetryService from './services/telemetryService.js';
import { initSocket, closeSocket, emitDeviceUpdate, emitDevicesSnapshot, emitTuyaError } from './sockets/socketManager.js';
import logger from './utils/logger.js';

const server = http.createServer(app);
initSocket(server);

let isShuttingDown = false;

async function bootstrap() {
  const dbStatus = await testConnection();
  if (dbStatus.connected) {
    logger.info(`MySQL conectado (${dbStatus.version}) en ${dbStatus.latencyMs}ms`);
    try {
      const devices = await tuyaService.loadDevicesFromDb();
      logger.info(`Caché inicial cargada desde MySQL: ${devices.length} dispositivo(s)`);
    } catch (err) {
      logger.warn('No se pudo precargar dispositivos desde MySQL', { error: err.message });
    }
  } else {
    logger.error('No se pudo conectar a MySQL al arrancar (el servidor seguirá activo para diagnóstico)', {
      error: dbStatus.error,
    });
  }

  await tuyaService.loadTuyaCredentials();
  await mysaService.loadMysaCredentials();

  // Registrar callback en vivo de Mysa SIEMPRE (aunque las credenciales se agreguen luego desde la UI)
  mysaService.registerRealtimeCallback((device) => {
    tuyaService.upsertDeviceInCache(device);
    emitDeviceUpdate(device);
    telemetryService.recordDeviceSnapshot(device).catch(() => {});
  });

  if (tuyaService.isTuyaConfigured()) {
    logger.info('Tuya Cloud API configurada. Ejecutando sincronización inicial única + iniciando consumidor Pulsar...');
    // Consulta REST inicial única al arrancar el servidor para poblar caché en memoria
    tuyaService
      .syncDevices()
      .then((res) => {
        emitTuyaError(null);
        emitDevicesSnapshot(res.devices);
        logger.info(`Sincronización inicial única de Tuya completada (${res.devices.length} dispositivos en caché)`);
      })
      .catch((err) => {
        emitTuyaError(tuyaService.getLastSyncError() || { message: err.message, at: new Date().toISOString() });
        logger.warn('Error en sincronización inicial de Tuya (Pulsar seguirá escuchando en tiempo real)', {
          error: err.message,
        });
      });

    // Suscripción en tiempo real vía Tuya Message Queue (Pulsar WebSocket)
    tuyaPulsarService.start();
  } else {
    logger.warn('Tuya Cloud API pendiente de credenciales (Cuenta o .env)');
  }

  if (mysaService.isMysaConfigured()) {
    logger.info('Mysa Smart Thermostats configurado');
    mysaService
      .syncMysaDevices()
      .then(() => tuyaService.loadDevicesFromDb())
      .catch((err) => logger.warn('Error en sincronización inicial de Mysa', { error: err.message }));
  }

  server.listen(env.port, () => {
    logger.info(`PulseGrid escuchando en el puerto ${env.port} [${env.nodeEnv}]`);
    automationEngine.registerEmailDispatcher(emailService.sendAlert);
    automationEngine.startScheduler();
  });
}

async function shutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  logger.info(`Señal ${signal} recibida. Cerrando PulseGrid ordenadamente...`);

  const forceExitTimer = setTimeout(() => {
    logger.error('Tiempo de cierre agotado, forzando salida');
    process.exit(1);
  }, 10000);
  forceExitTimer.unref();

  try {
    automationEngine.stopScheduler();
    await tuyaPulsarService.stop();
    await mysaService.stopMysaRealtime();
    await closeSocket();
    await new Promise((resolve) => server.close(resolve));
    await closePool();
    logger.info('Cierre limpio completado');
    process.exit(0);
  } catch (err) {
    logger.error('Error durante el cierre limpio', err);
    process.exit(1);
  }
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

process.on('unhandledRejection', (reason) => {
  logger.error('Promesa rechazada no manejada', reason instanceof Error ? reason : { reason });
});

process.on('uncaughtException', (err) => {
  logger.error('Excepción no capturada', err);
  shutdown('uncaughtException');
});

bootstrap();
