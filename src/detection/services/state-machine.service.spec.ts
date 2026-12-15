import { Test, TestingModule } from '@nestjs/testing';
import { StateMachineService } from './state-machine.service';
import { DistanceValidatorService } from './distance-validator.service';
import { MotionState, IDeviceMotionState } from '../models';
import { IPositionEvent } from '../../interfaces';

/**
 * Ciclo de vida de las paradas en transiciones IDLE↔STOPPED (caso 7079, 2026-04-17):
 * la parada no se fragmenta por toggles de ignición. Y el tiempo con motor encendido
 * dentro de la parada (stopIgnitionOnSec) cuenta sólo lo que estuvo encendido.
 */
describe('StateMachineService — stop lifecycle in IDLE↔STOPPED transitions', () => {
  let service: StateMachineService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [StateMachineService, DistanceValidatorService],
    }).compile();

    service = module.get<StateMachineService>(StateMachineService);
  });

  /** Device con sensor de ignición activo (modo Ignition-First). */
  const IGN = { hasIgnition: true, lastIgnitionSeenAt: new Date() };

  /** Construye un IPositionEvent. */
  const pos = (overrides: Partial<IPositionEvent>): IPositionEvent => ({
    deviceId: '7079',
    timestamp: 0,
    latitude: -34.75,
    longitude: -58.28,
    speed: 0,
    ignition: false,
    ...overrides,
  });

  /** State inicial en IDLE con stop abierto desde `stopStartTime`. */
  const idleStateWithStop = (
    stopStartTime: number,
    lastTimestamp: number,
  ): IDeviceMotionState => ({
    deviceId: '7079',
    state: MotionState.IDLE,
    stateStartTime: stopStartTime,
    lastTimestamp,
    lastLat: -34.75,
    lastLon: -58.28,
    lastSpeed: 0,
    lastIgnition: true,
    lastUpdate: lastTimestamp,
    version: 1,
    currentStopId: 'stop_7079_old_idle',
    stopStartTime,
    stopStartLat: -34.75,
    stopStartLon: -58.28,
    stopReason: 'no_movement',
    // Encendido desde el inicio de la parada hasta el último reporte.
    stopIgnitionOnSec: (lastTimestamp - stopStartTime) / 1000,
    stopIgnitionTracked: true,
    recentPositions: [],
  });

  /** State inicial en STOPPED (ignition OFF) con stop abierto. */
  const stoppedStateWithStop = (
    stopStartTime: number,
    lastTimestamp: number,
  ): IDeviceMotionState => ({
    deviceId: '7079',
    state: MotionState.STOPPED,
    stateStartTime: stopStartTime,
    lastTimestamp,
    lastLat: -34.75,
    lastLon: -58.28,
    lastSpeed: 0,
    lastIgnition: false,
    lastUpdate: lastTimestamp,
    version: 1,
    currentStopId: 'stop_7079_old_stopped',
    stopStartTime,
    stopStartLat: -34.75,
    stopStartLon: -58.28,
    stopReason: 'ignition_off',
    stopIgnitionOnSec: 0,
    stopIgnitionTracked: true,
    recentPositions: [],
  });

  describe('IDLE → STOPPED (ignición se apaga durante parada)', () => {
    // La parada NO se fragmenta por toggles de ignición: sigue siendo la misma.
    it('keeps the same stop open (no endStop/startStop)', () => {
      const prior = idleStateWithStop(0, 60_000);
      const result = service.processPosition(
        pos({ timestamp: 120_000, ignition: false, speed: 0 }),
        prior,
        IGN,
      );

      expect(result.previousState).toBe(MotionState.IDLE);
      expect(result.newState).toBe(MotionState.STOPPED);
      expect(result.actions.endStop).toBe(false);
      expect(result.actions.startStop).toBe(false);
      expect(result.previousStop).toBeUndefined();
      expect(result.updatedState.currentStopId).toBe('stop_7079_old_idle');
      expect(result.updatedState.stopStartTime).toBe(0);
    });

    it('counts the interval before ignition off as engine on', () => {
      // 0..60s encendido (ya acumulado), 60..120s el último reporte decía ON.
      const prior = idleStateWithStop(0, 60_000);
      const result = service.processPosition(
        pos({ timestamp: 120_000, ignition: false, speed: 0 }),
        prior,
        IGN,
      );

      expect(result.updatedState.stopIgnitionOnSec).toBe(120);
      expect(result.updatedState.stopIgnitionTracked).toBe(true);
    });
  });

  describe('STOPPED → IDLE (se enciende el motor después de parada larga)', () => {
    it('keeps the same stop and does not count the off interval', () => {
      // Gap pequeño entre lastTimestamp y position.timestamp para evitar handleLargeGap.
      const prior = stoppedStateWithStop(0, 7_199_000);
      const result = service.processPosition(
        pos({ timestamp: 7_200_000, ignition: true, speed: 0 }),
        prior,
        IGN,
      );

      expect(result.previousState).toBe(MotionState.STOPPED);
      expect(result.newState).toBe(MotionState.IDLE);
      expect(result.actions.endStop).toBe(false);
      expect(result.actions.startStop).toBe(false);
      expect(result.updatedState.currentStopId).toBe('stop_7079_old_stopped');
      expect(result.updatedState.stopIgnitionOnSec).toBe(0);
    });
  });

  describe('tiempo con motor encendido dentro de la parada', () => {
    it('does not count a long silence as engine on', () => {
      // Último reporte con ignición ON y después 20 min sin reportes (> maxGapDuration).
      const prior = idleStateWithStop(0, 60_000);
      const result = service.processPosition(
        pos({ timestamp: 60_000 + 20 * 60_000, ignition: true, speed: 0 }),
        prior,
        IGN,
      );

      expect(result.updatedState.currentStopId).toBe('stop_7079_old_idle');
      expect(result.updatedState.stopIgnitionOnSec).toBe(60);
    });

    it('starts a new stop at 0 seconds on', () => {
      const prior: IDeviceMotionState = {
        deviceId: '7079',
        state: MotionState.MOVING,
        stateStartTime: 0,
        lastTimestamp: 60_000,
        lastLat: -34.75,
        lastLon: -58.28,
        lastSpeed: 30,
        lastIgnition: true,
        lastUpdate: 60_000,
        version: 1,
        recentPositions: [],
      };
      const result = service.processPosition(
        pos({ timestamp: 61_000, ignition: true, speed: 0 }),
        prior,
        IGN,
      );

      expect(result.newState).toBe(MotionState.IDLE);
      expect(result.actions.startStop).toBe(true);
      expect(result.updatedState.stopReason).toBe('no_movement');
      expect(result.updatedState.stopIgnitionOnSec).toBe(0);
      expect(result.updatedState.stopIgnitionTracked).toBe(true);
    });

    it('leaves stops opened before this field without data', () => {
      const prior = idleStateWithStop(0, 60_000);
      delete prior.stopIgnitionOnSec;
      delete prior.stopIgnitionTracked;
      const result = service.processPosition(
        pos({ timestamp: 120_000, ignition: false, speed: 0 }),
        prior,
        IGN,
      );

      expect(result.updatedState.stopIgnitionTracked).toBe(false);
      expect(result.updatedState.stopIgnitionOnSec).toBeUndefined();
    });

    it('is not tracked for motion-only devices', () => {
      const prior = stoppedStateWithStop(0, 60_000);
      prior.stopIgnitionTracked = false;
      const result = service.processPosition(
        pos({ timestamp: 120_000, ignition: false, speed: 0 }),
        prior,
      );

      expect(result.updatedState.stopIgnitionTracked).toBe(false);
      expect(result.updatedState.stopIgnitionOnSec).toBe(0);
    });
  });

  describe('IDLE → MOVING (sólo endStop, sin startStop)', () => {
    it('does not populate previousStop when only endStop fires', () => {
      // Stop IDLE de 6 minutos → vehículo acelera.
      // speedAvg30s debe ser alto para que determineState transicione a MOVING
      // (la lógica exige velocidad instantánea Y promedio sobre minMovingSpeed).
      const prior = idleStateWithStop(0, 360_000);
      prior.speedAvg30s = 30;
      const result = service.processPosition(
        pos({ timestamp: 360_000, ignition: true, speed: 30 }),
        prior,
        IGN,
      );

      expect(result.previousState).toBe(MotionState.IDLE);
      expect(result.newState).toBe(MotionState.MOVING);
      expect(result.actions.endStop).toBe(true);
      expect(result.actions.startStop).toBe(false);
      expect(result.previousStop).toBeUndefined();
      // updatedState conserva los datos del stop viejo (processor los usará).
      expect(result.updatedState.currentStopId).toBe('stop_7079_old_idle');
      expect(result.updatedState.stopStartTime).toBe(0);
    });
  });

  describe('MOVING → STOPPED (sólo startStop, trip sigue abierto)', () => {
    it('does not populate previousStop when only startStop fires', () => {
      const prior: IDeviceMotionState = {
        deviceId: '7079',
        state: MotionState.MOVING,
        stateStartTime: 0,
        lastTimestamp: 60_000,
        lastLat: -34.75,
        lastLon: -58.28,
        lastSpeed: 30,
        lastIgnition: true,
        lastUpdate: 60_000,
        version: 1,
        currentTripId: 'trip_7079_abc',
        tripStartTime: 0,
        tripStartLat: -34.75,
        tripStartLon: -58.28,
        recentPositions: [],
      };

      const result = service.processPosition(
        pos({ timestamp: 120_000, ignition: false, speed: 0 }),
        prior,
        IGN,
      );

      expect(result.newState).toBe(MotionState.STOPPED);
      expect(result.actions.startStop).toBe(true);
      expect(result.actions.endStop).toBe(false);
      expect(result.previousStop).toBeUndefined();
    });
  });

  describe('regresión caso 7079 — parada larga con oscilación de ignición', () => {
    /**
     * Secuencia real del 2026-04-17:
     *   - IDLE con motor encendido durante 1 minuto
     *   - se apaga ignición (IDLE → STOPPED)
     *   - quieto 2h con motor apagado
     *   - se enciende ignición (STOPPED → IDLE)
     *   - se empieza a mover (IDLE → MOVING)
     *
     * Es UNA sola parada (no se fragmenta por la ignición). Al cerrarse dura ~2h y el
     * motor estuvo encendido sólo ~61s: no tiene que salir como "detenido y encendido".
     */
    it('keeps one stop and reports only the real engine-on time', () => {
      // (1) t=0..59s — IDLE con motor encendido.
      let state = idleStateWithStop(0, 59_000);

      // (2) t=60s — IDLE → STOPPED (ignición OFF).
      const r1 = service.processPosition(
        pos({ timestamp: 60_000, ignition: false, speed: 0 }),
        state,
        IGN,
      );
      expect(r1.actions.endStop || r1.actions.startStop).toBe(false);
      state = { ...r1.updatedState };

      // (3) quieto 2h con motor apagado; el tracker siguió reportando (sin gap).
      state.lastTimestamp = 7_259_000;

      // (4) t=7260s — STOPPED → IDLE (ignición ON, speed=0).
      const r2 = service.processPosition(
        pos({ timestamp: 7_260_000, ignition: true, speed: 0 }),
        state,
        IGN,
      );
      expect(r2.actions.endStop || r2.actions.startStop).toBe(false);
      state = { ...r2.updatedState };

      // (5) t=7620s — IDLE → MOVING.
      state.lastTimestamp = 7_619_000;
      state.speedAvg30s = 30;
      const r3 = service.processPosition(
        pos({ timestamp: 7_620_000, ignition: true, speed: 30 }),
        state,
        IGN,
      );
      expect(r3.actions.endStop).toBe(true);
      expect(r3.actions.startStop).toBe(false);
      expect(r3.updatedState.currentStopId).toBe('stop_7079_old_idle');
      expect(r3.updatedState.stopStartTime).toBe(0);
      // 59 (inicial) + 1 (59→60s, ON) + 0 (apagado) + 1 (7619→7620s, ON)
      expect(r3.updatedState.stopIgnitionOnSec).toBe(61);
    });
  });
});
