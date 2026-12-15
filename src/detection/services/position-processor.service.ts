import { Injectable, Logger } from '@nestjs/common';
import {
  IPositionEvent,
  ITripStartedEvent,
  ITripCompletedEvent,
  ITripDiscardedEvent,
  IStopStartedEvent,
  IStopCompletedEvent,
  ITrackerStateChangedEvent,
} from '../../interfaces';
import { StateMachineService } from './state-machine.service';
import { DeviceStateService } from './device-state.service';
import { EventPublisherService } from './event-publisher.service';
import { TrackerStateService } from './tracker-state.service';
import { TripRepository } from '../../database/repositories/trip.repository';
import { StopRepository } from '../../database/repositories/stop.repository';
import { IAvanceTrip } from '../../database/repositories/trip.repository';
import { IDeviceMotionState } from '../models';

/**
 * Servicio principal de procesamiento de posiciones GPS
 *
 * Orquesta:
 * - Validación de posiciones
 * - Throttling
 * - Máquina de estados
 * - Cálculo de odómetro
 * - Persistencia de estado
 * - Publicación de eventos
 */
@Injectable()
export class PositionProcessorService {
  private readonly logger = new Logger(PositionProcessorService.name);
  private processedCount = 0;
  private errorCount = 0;

  // Cache para throttling de updates de trips (tripId -> last update timestamp)
  private lastTripUpdateTime = new Map<string, number>();
  // Idem para stops (stopId -> last update timestamp). Mantiene "viva" la parada en curso
  // ante el orphan cleanup mientras el tracker sigue reportando.
  private lastStopUpdateTime = new Map<string, number>();
  private readonly TRIP_UPDATE_THROTTLE_MS = 60000; // 60 segundos

  constructor(
    private readonly stateMachine: StateMachineService,
    private readonly deviceState: DeviceStateService,
    private readonly eventPublisher: EventPublisherService,
    private readonly trackerState: TrackerStateService,
    private readonly tripRepository: TripRepository,
    private readonly stopRepository: StopRepository,
  ) {
    // Log de métricas cada minuto
    setInterval(() => {
      this.logger.log(
        `Metrics: ${this.processedCount} positions processed, ${this.errorCount} errors`,
      );
      this.processedCount = 0;
      this.errorCount = 0;
    }, 60000);

    // Cleanup del cache de throttling cada 10 minutos
    setInterval(() => {
      const now = Date.now();
      const cutoff = now - this.TRIP_UPDATE_THROTTLE_MS * 2;
      for (const [tripId, timestamp] of this.lastTripUpdateTime.entries()) {
        if (timestamp < cutoff) {
          this.lastTripUpdateTime.delete(tripId);
        }
      }
      for (const [stopId, timestamp] of this.lastStopUpdateTime.entries()) {
        if (timestamp < cutoff) {
          this.lastStopUpdateTime.delete(stopId);
        }
      }
    }, 600000);
  }

  /**
   * Procesa una nueva posición GPS
   */
  async processPosition(position: IPositionEvent): Promise<void> {
    const startTime = Date.now();

    try {
      // 1. Verificar throttling
      const isThrottled = await this.deviceState.isPositionThrottled(
        position.deviceId,
        position.timestamp,
      );

      if (isThrottled) {
        this.logger.debug(`Position throttled for device ${position.deviceId}`);
        return;
      }

      // 2. Actualizar estado del tracker (odómetro, última posición, etc.)
      await this.trackerState.updateWithPosition(position);

      // 3. Obtener estado actual del dispositivo
      const currentState = await this.deviceState.getDeviceState(
        position.deviceId,
      );

      // 4. Procesar con la máquina de estados
      const trackerStateForSM = await this.trackerState.getState(
        position.deviceId,
      );
      const hasIgnition = trackerStateForSM?.hasIgnition === true;
      const lastIgnitionSeenAt = trackerStateForSM?.lastIgnitionSeenAt;
      const result = this.stateMachine.processPosition(position, currentState, {
        hasIgnition,
        lastIgnitionSeenAt,
      });

      // 5. Guardar nuevo estado
      await this.deviceState.saveDeviceState(result.updatedState);

      // 6. Ejecutar acciones (publicar eventos)
      await this.executeActions(position, result);

      // 7. Publicar evento de cambio de estado si ocurrió transición
      if (result.transitionOccurred) {
        await this.publishStateChangeEvent(position, result);

        this.logger.log(
          `State transition for device ${position.deviceId}: ` +
            `${result.previousState} → ${result.newState} ` +
            `(${result.reason})`,
        );
      }

      // 8. Actualizar updated_at del trip si hay uno activo (throttled), junto con su
      // avance (distancia, velocidades, última posición). Permite que el cleanup detecte
      // trips huérfanos cuando el tracker deja de reportar y que, si los cierra, lo haga
      // con los últimos valores conocidos en lugar de 0.
      await this.updateTripTimestamp(
        result.updatedState.currentTripId,
        position,
        result.updatedState,
      );

      // 8b. Idem para la parada en curso: refrescar su updated_at mientras el tracker reporta.
      // Sin esto, una parada larga (vehículo estacionado) nunca refresca updated_at y el
      // orphan cleanup la cierra a los ~30min con duración ~0, haciéndola desaparecer del mapa.
      await this.updateStopTimestamp(
        result.updatedState.currentStopId,
        this.ignitionOnSeconds(
          result.updatedState.stopIgnitionTracked,
          result.updatedState.stopIgnitionOnSec,
        ),
      );

      this.processedCount++;

      const processingTime = Date.now() - startTime;
      if (processingTime > 100) {
        this.logger.warn(
          `Slow position processing for device ${position.deviceId}: ${processingTime}ms`,
        );
      }
    } catch (error) {
      this.errorCount++;
      this.logger.error(
        `Error processing position for device ${position.deviceId}`,
        error.stack,
      );
    }
  }

  /**
   * Ejecuta las acciones determinadas por la máquina de estados
   */
  private async executeActions(
    position: IPositionEvent,
    result: any,
  ): Promise<void> {
    const { actions, updatedState, overnightGap } = result;

    // Si se detectó un overnight gap, notificar al TrackerStateService
    // para tracking de problemas de energía
    if (overnightGap?.detected) {
      await this.trackerState.onOvernightGapDetected(
        position.deviceId,
        overnightGap.durationSeconds,
      );
    }

    try {
      // Obtener tracker state para incluir odómetro con offset en eventos
      const trackerState = await this.trackerState.getState(position.deviceId);
      const displayOdometer = trackerState
        ? trackerState.totalOdometer + (trackerState.odometerOffset || 0)
        : 0;

      // IMPORTANTE: Finalizar trip ANTES de iniciar nuevo para evitar race conditions
      // Usamos previousTrip cuando está disponible (auto-close) para tener los datos correctos

      // Descartar trip
      if (actions.discardTrip) {
        // Obtener datos del trip a descartar
        // Si startTrip también es true, los datos están en previousTrip (ya inicializamos nuevo)
        // Si startTrip es false, los datos están en updatedState
        const tripData = result.previousTrip || {
          tripId: updatedState.currentTripId,
          startTime: updatedState.tripStartTime || 0,
          distance: updatedState.tripDistance || 0,
        };

        if (tripData.tripId) {
          const tripDuration =
            (updatedState.lastTimestamp - tripData.startTime) / 1000;
          const tripDistance = tripData.distance;

          // Solo publicar evento si el trip fue confirmado (ya está en BD)
          // Si nunca fue confirmado, simplemente limpiamos el estado sin notificar
          const wasConfirmed = result.previousTrip
            ? result.previousTrip.confirmed
            : updatedState.tripConfirmed;

          if (wasConfirmed) {
            // Determinar razón del descarte
            let reason: ITripDiscardedEvent['reason'] = 'below_minimums';
            if (tripDuration < 60) {
              reason = 'too_short';
            } else if (tripDistance < 100) {
              reason = 'too_small_distance';
            }

            const event: ITripDiscardedEvent = {
              tripId: tripData.tripId,
              deviceId: position.deviceId,
              reason,
              duration: Math.round(tripDuration),
              distance: Math.round(tripDistance),
            };

            await this.eventPublisher.publishTripDiscarded(event);

            this.logger.log(
              `Discarding trip ${tripData.tripId} for device ${position.deviceId}: ` +
                `${reason} (duration=${Math.round(tripDuration)}s, distance=${Math.round(tripDistance)}m)`,
            );
          } else {
            // Trip no confirmado, descarte silencioso
            this.logger.debug(
              `Silently discarding unconfirmed trip ${tripData.tripId} for device ${position.deviceId}: ` +
                `duration=${Math.round(tripDuration)}s, distance=${Math.round(tripDistance)}m`,
            );
          }
        }

        // Solo limpiar estado si NO vamos a iniciar uno nuevo inmediatamente
        // Si startTrip también es true, el nuevo trip ya está inicializado en updatedState
        // y limpiar aquí sobrescribiría los datos del nuevo trip
        if (!actions.startTrip) {
          updatedState.currentTripId = undefined;
          updatedState.tripStartTime = undefined;
          updatedState.tripStartLat = undefined;
          updatedState.tripStartLon = undefined;
          updatedState.tripDistance = undefined;
          updatedState.tripMaxSpeed = undefined;
          updatedState.tripStopsCount = undefined;
          updatedState.tripConfirmed = undefined;
          updatedState.tripMetadata = undefined;

          await this.deviceState.saveDeviceState(updatedState);
        }
      }

      // Finalizar trip (con evento)
      if (actions.endTrip) {
        // Si hay previousTrip, usar esos datos (caso auto-close)
        // Si no, usar updatedState (caso trip normal con ignición OFF)
        const tripData = result.previousTrip || {
          tripId: updatedState.currentTripId,
          startTime: updatedState.tripStartTime || 0,
          startLat: updatedState.tripStartLat || 0,
          startLon: updatedState.tripStartLon || 0,
          distance: updatedState.tripDistance || 0,
          maxSpeed: updatedState.tripMaxSpeed || 0,
          stopsCount: updatedState.tripStopsCount || 0,
        };

        // Fin del trip estilo Traccar: si el cierre es por una parada, el trip termina en el
        // INICIO de la parada (result.tripClosure), no "ahora" — el tiempo estacionado es del
        // stop, no del trip. Si no hay parada (cierre por gap en movimiento), usa lastTimestamp.
        const tripEndMs =
          result.tripClosure?.endTime ?? updatedState.lastTimestamp;
        const tripDuration = (tripEndMs - tripData.startTime) / 1000;

        // CRÍTICO: Calcular distancia del trip desde el odómetro global del TrackerState
        // Esto incluye TODA la distancia recorrida durante el trip, incluso durante stops
        // El state-machine solo acumula distancia cuando hay tripId activo,
        // pero el TrackerState acumula SIEMPRE, resolviendo el bug de pérdida de distancia
        let tripDistance = tripData.distance; // Fallback al valor anterior
        if (trackerState && trackerState.tripOdometerStart !== undefined) {
          tripDistance =
            trackerState.totalOdometer - trackerState.tripOdometerStart;
          this.logger.log(
            `Trip ${tripData.tripId} distance: state-machine=${tripData.distance}m, ` +
              `odometer-based=${tripDistance}m (diff=${tripDistance - tripData.distance}m)`,
          );
        } else {
          this.logger.warn(
            `TrackerState not available for ${position.deviceId}, using state-machine distance`,
          );
        }

        // Fin del trip = donde el vehículo se detuvo (inicio de la parada) si el cierre es por
        // parada (tripClosure); sino, el stop que se cierra simultáneo; sino, la última posición.
        const endLat =
          result.tripClosure?.endLat ??
          ((actions.endStop && updatedState.stopStartLat) ||
            updatedState.lastLat);
        const endLon =
          result.tripClosure?.endLon ??
          ((actions.endStop && updatedState.stopStartLon) ||
            updatedState.lastLon);

        const event: ITripCompletedEvent = {
          tripId: tripData.tripId,
          deviceId: position.deviceId,
          startTime: new Date(tripData.startTime).toISOString(),
          endTime: new Date(tripEndMs).toISOString(),
          duration: Math.round(tripDuration),
          distance: Math.round(tripDistance), // Usar odómetro global
          avgSpeed: this.calculateAvgSpeed(tripDistance, tripDuration), // Recalcular con distancia correcta
          maxSpeed: Math.round(tripData.maxSpeed),
          stopsCount: tripData.stopsCount,
          startLocation: {
            type: 'Point',
            coordinates: [tripData.startLon, tripData.startLat],
          },
          endLocation: {
            type: 'Point',
            coordinates: [endLon, endLat],
          },
          detectionMethod: position.ignition ? 'ignition' : 'motion',
          currentState: (updatedState.currentMotionState || 'STOPPED') as
            | 'STOPPED'
            | 'IDLE'
            | 'MOVING',
          odometer: Math.round(displayOdometer),
          metadata: {
            ...updatedState.tripMetadata,
            closureType: 'natural', // Trip cerrado por cambio de estado del vehículo
          },
        };

        await this.eventPublisher.publishTripCompleted(event);

        // Notificar al TrackerStateService (para actualizar estadísticas)
        await this.trackerState.onTripCompleted(
          position.deviceId,
          event.duration,
          0, // idle time - TODO: calcular desde trip
          event.stopsCount,
        );

        // Solo limpiar datos del trip si NO vamos a iniciar uno nuevo inmediatamente
        // Si startTrip también es true, el nuevo trip ya está inicializado en updatedState
        // y limpiar aquí sobrescribiría los datos del nuevo trip
        if (!actions.startTrip) {
          updatedState.currentTripId = undefined;
          updatedState.tripStartTime = undefined;
          updatedState.tripStartLat = undefined;
          updatedState.tripStartLon = undefined;
          updatedState.tripDistance = undefined;
          updatedState.tripMaxSpeed = undefined;
          updatedState.tripStopsCount = undefined;
          updatedState.tripConfirmed = undefined;
          updatedState.tripMetadata = undefined;

          await this.deviceState.saveDeviceState(updatedState);
        }
      }

      // Iniciar trip (DESPUÉS de finalizar el anterior para evitar race conditions)
      if (actions.startTrip && updatedState.currentTripId) {
        // Guardar metadata del position en el estado para cuando se complete el trip
        updatedState.tripMetadata = position.metadata;

        // NO publicar inmediatamente - esperar a que el trip cumpla mínimos
        // El trip se publicará en la siguiente posición si cumple >= 100m o >= 3 posiciones
        this.logger.debug(
          `Trip ${updatedState.currentTripId} created for device ${position.deviceId}, waiting for confirmation`,
        );

        // Notificar al TrackerStateService (esto no persiste en BD, solo trackea odómetro)
        await this.trackerState.onTripStarted(
          position.deviceId,
          updatedState.currentTripId,
          updatedState.tripStartLat,
          updatedState.tripStartLon,
        );
      }

      // Verificar si un trip existente debe ser confirmado (publicado a BD)
      if (
        updatedState.currentTripId &&
        !updatedState.tripConfirmed &&
        !actions.startTrip // No verificar en la misma posición que inicia
      ) {
        const tripDistance = updatedState.tripDistance || 0;
        const tripPositionCount = updatedState.tripPositionCount || 0;

        // Confirmar si cumple >= 100m O >= 3 posiciones
        if (tripDistance >= 100 || tripPositionCount >= 3) {
          updatedState.tripConfirmed = true;

          const event: ITripStartedEvent = {
            tripId: updatedState.currentTripId,
            deviceId: position.deviceId,
            startTime: new Date(updatedState.tripStartTime).toISOString(),
            startLocation: {
              type: 'Point',
              coordinates: [
                updatedState.tripStartLon,
                updatedState.tripStartLat,
              ],
            },
            detectionMethod: position.ignition ? 'ignition' : 'motion',
            currentState: 'MOVING',
            odometer: Math.round(displayOdometer),
            metadata: updatedState.tripMetadata || position.metadata,
          };

          await this.eventPublisher.publishTripStarted(event);

          this.logger.log(
            `Trip ${updatedState.currentTripId} confirmed for device ${position.deviceId}: ` +
              `${Math.round(tripDistance)}m, ${tripPositionCount} positions`,
          );

          // Guardar estado actualizado con tripConfirmed = true
          await this.deviceState.saveDeviceState(updatedState);
        }
      }

      // ORDEN CRÍTICO: Finalizar stop ANTES de iniciar uno nuevo.
      // En transiciones IDLE↔STOPPED la state-machine marca endStop y startStop
      // simultáneamente; si se invierte el orden, startStop sobrescribe currentStopId
      // antes de publicar stop:completed → el stop real queda huérfano y se publica
      // un stop:completed con duration=0 para el stop nuevo. Ver TRIPERO_AUDIT_REPORT.md.

      // Finalizar stop
      if (actions.endStop) {
        // Si hay previousStop, usar esos datos (endStop+startStop simultáneos).
        // Si no, usar updatedState (sólo endStop, datos aún no sobrescritos).
        const stopData = result.previousStop
          ? {
              stopId: result.previousStop.stopId,
              startTime: result.previousStop.startTime,
              startLat: result.previousStop.startLat,
              startLon: result.previousStop.startLon,
              reason: result.previousStop.reason,
              metadata: result.previousStop.metadata,
              ignitionTracked: result.previousStop.ignitionTracked,
              ignitionOnSec: result.previousStop.ignitionOnSec,
            }
          : {
              stopId: updatedState.currentStopId,
              startTime: updatedState.stopStartTime,
              startLat: updatedState.stopStartLat,
              startLon: updatedState.stopStartLon,
              reason: updatedState.stopReason,
              metadata: updatedState.stopMetadata,
              ignitionTracked: updatedState.stopIgnitionTracked,
              ignitionOnSec: updatedState.stopIgnitionOnSec,
            };

        if (stopData.stopId && stopData.startTime !== undefined) {
          // Guard: si el fin del stop cae ANTES de su inicio (duración negativa por
          // oscilación de estados / snapshot desfasado), clampear el fin = inicio (duración 0)
          // para no persistir basura (end < start). El front igual filtra stops muy cortos.
          let stopEndMs = position.timestamp;
          let stopDuration = (stopEndMs - stopData.startTime) / 1000;
          if (stopDuration < 0) {
            this.logger.warn(
              `Stop ${stopData.stopId} con duración negativa (${Math.round(stopDuration)}s) ` +
                `para device ${position.deviceId}: clamp a 0 (end=start)`,
            );
            stopEndMs = stopData.startTime;
            stopDuration = 0;
          }

          const event: IStopCompletedEvent = {
            stopId: stopData.stopId,
            tripId: updatedState.currentTripId,
            deviceId: position.deviceId,
            startTime: new Date(stopData.startTime).toISOString(),
            endTime: new Date(stopEndMs).toISOString(),
            duration: Math.round(stopDuration),
            location: {
              type: 'Point',
              coordinates: [stopData.startLon, stopData.startLat],
            },
            reason: stopData.reason || 'no_movement',
            ignitionOnSeconds: this.ignitionOnSeconds(
              stopData.ignitionTracked,
              stopData.ignitionOnSec,
              Math.round(stopDuration),
            ),
            currentState: (updatedState.currentMotionState || 'MOVING') as
              | 'STOPPED'
              | 'IDLE'
              | 'MOVING',
            odometer: Math.round(displayOdometer),
            metadata: {
              ...stopData.metadata,
              closureType: 'natural',
            },
          };

          await this.eventPublisher.publishStopCompleted(event);

          // Incrementar contador de stops en el trip
          if (updatedState.currentTripId) {
            updatedState.tripStopsCount =
              (updatedState.tripStopsCount || 0) + 1;
          }

          // Limpiar datos del stop SOLO si no vamos a iniciar uno nuevo inmediatamente.
          // Si startStop también es true, el bloque siguiente ya sobrescribirá estos campos
          // con el stopId nuevo generado aquí por el processor.
          if (!actions.startStop) {
            updatedState.currentStopId = undefined;
            updatedState.stopStartTime = undefined;
            updatedState.stopStartLat = undefined;
            updatedState.stopStartLon = undefined;
            updatedState.stopReason = undefined;
            updatedState.stopMetadata = undefined;
            updatedState.stopIgnitionOnSec = undefined;
            updatedState.stopIgnitionTracked = undefined;

            await this.deviceState.saveDeviceState(updatedState);
          }

          this.logger.debug(
            `Stop ${event.stopId} completed for device ${position.deviceId}: ${event.duration}s`,
          );
        } else {
          this.logger.warn(
            `endStop requested for device ${position.deviceId} but no stop data available`,
          );
        }
      }

      // Iniciar stop (DESPUÉS de finalizar el anterior para evitar race conditions).
      // IMPORTANTE: usar los valores que ya computó la state-machine (currentStopId, stopStartTime,
      // stopStartLat/Lon, stopReason). Así respeta el backdate de 'gap' (parada nocturna) y la razón
      // correcta (IDLE→no_movement), y el stopId coincide con el del stop:completed.
      if (actions.startStop) {
        const stopId =
          updatedState.currentStopId ||
          `stop_${position.deviceId}_${Date.now()}_${Math.random().toString(36).substring(7)}`;
        const reason = updatedState.stopReason || 'no_movement';
        const startMs = updatedState.stopStartTime ?? position.timestamp;
        const stopLat = updatedState.stopStartLat ?? position.latitude;
        const stopLon = updatedState.stopStartLon ?? position.longitude;
        const stopMetadata =
          updatedState.stopMetadata || position.metadata || updatedState.tripMetadata;

        const event: IStopStartedEvent = {
          stopId,
          tripId: updatedState.currentTripId,
          deviceId: position.deviceId,
          startTime: new Date(startMs).toISOString(),
          location: {
            type: 'Point',
            coordinates: [stopLon, stopLat],
          },
          reason,
          ignitionOnSeconds: this.ignitionOnSeconds(
            updatedState.stopIgnitionTracked,
            0,
          ),
          currentState: 'IDLE',
          odometer: Math.round(displayOdometer),
          metadata: stopMetadata,
        };

        await this.eventPublisher.publishStopStarted(event);

        // La state-machine ya seteó currentStopId/stopStartTime/etc.; solo persistimos metadata.
        updatedState.currentStopId = stopId;
        updatedState.stopMetadata = stopMetadata;
        await this.deviceState.saveDeviceState(updatedState);

        this.logger.debug(
          `Stop ${stopId} started for device ${position.deviceId} ` +
            `(reason: ${reason}, start: ${new Date(startMs).toISOString()})`,
        );
      }

      // Parada 'gap' CERRADA: el vehículo reapareció CERCA tras un silencio largo pero ya
      // EN MOVIMIENTO. El silencio fue una parada completa → se publica stop:started y
      // stop:completed de una sola vez (start = inicio del silencio, end = reanudación).
      // El trip nuevo ya se inició por separado (startTrip) en la misma transición.
      if (result.closedGapStop) {
        const g = result.closedGapStop;
        const gapStopId = `stop_${position.deviceId}_${g.startTime}_gap`;
        const gapDurationSec = Math.max(
          0,
          Math.round((g.endTime - g.startTime) / 1000),
        );
        const startedEvent: IStopStartedEvent = {
          stopId: gapStopId,
          tripId: undefined,
          deviceId: position.deviceId,
          startTime: new Date(g.startTime).toISOString(),
          location: { type: 'Point', coordinates: [g.startLon, g.startLat] },
          reason: 'gap',
          currentState: 'MOVING',
          odometer: Math.round(displayOdometer),
          metadata: position.metadata,
        };
        await this.eventPublisher.publishStopStarted(startedEvent);

        const completedEvent: IStopCompletedEvent = {
          stopId: gapStopId,
          tripId: undefined,
          deviceId: position.deviceId,
          startTime: new Date(g.startTime).toISOString(),
          endTime: new Date(g.endTime).toISOString(),
          duration: gapDurationSec,
          location: { type: 'Point', coordinates: [g.startLon, g.startLat] },
          reason: 'gap',
          // Un silencio cuenta como motor apagado.
          ignitionOnSeconds: this.ignitionOnSeconds(
            updatedState.ignitionModeActive,
            0,
          ),
          currentState: 'MOVING',
          odometer: Math.round(displayOdometer),
          metadata: { closureType: 'gap' },
        };
        await this.eventPublisher.publishStopCompleted(completedEvent);

        this.logger.log(
          `Closed gap stop ${gapStopId} for device ${position.deviceId}: ` +
            `${gapDurationSec}s (${new Date(g.startTime).toISOString()} → ${new Date(g.endTime).toISOString()})`,
        );
      }
    } catch (error) {
      this.logger.error(
        `Error executing actions for device ${position.deviceId}`,
        error.stack,
      );
    }
  }

  /**
   * Publica evento de cambio de estado del tracker
   */
  private async publishStateChangeEvent(
    position: IPositionEvent,
    result: any,
  ): Promise<void> {
    try {
      // Obtener el tracker state para conocer el odómetro con offset
      const trackerState = await this.trackerState.getState(position.deviceId);
      if (!trackerState) {
        this.logger.warn(
          `Cannot publish state change event: tracker state not found for ${position.deviceId}`,
        );
        return;
      }

      // Obtener el device motion state para información del trip actual
      const deviceState = result.updatedState;

      // Calcular odómetro con offset
      const displayOdometer =
        trackerState.totalOdometer + (trackerState.odometerOffset || 0);
      const totalKm = Math.round(displayOdometer / 1000);

      // Calcular edad de la última posición
      const now = Date.now();
      const age = Math.floor((now - position.timestamp) / 1000);

      // Construir información del odómetro
      const odometerInfo: any = {
        total: Math.round(displayOdometer),
        totalKm,
      };

      // Agregar info del trip actual si existe
      if (deviceState.currentTripId && deviceState.tripDistance !== undefined) {
        odometerInfo.currentTrip = Math.round(deviceState.tripDistance);
        odometerInfo.currentTripKm = Math.round(
          deviceState.tripDistance / 1000,
        );
      }

      // Construir información del trip actual (si existe)
      let currentTripInfo: any = undefined;
      if (deviceState.currentTripId && deviceState.tripStartTime) {
        const tripDuration = Math.floor(
          (now - deviceState.tripStartTime) / 1000,
        );
        const tripDistance = deviceState.tripDistance || 0;
        const avgSpeed =
          tripDuration > 0
            ? Math.round((tripDistance / tripDuration) * 3.6)
            : 0;

        currentTripInfo = {
          tripId: deviceState.currentTripId,
          startTime: new Date(deviceState.tripStartTime).toISOString(),
          duration: tripDuration,
          distance: Math.round(tripDistance),
          avgSpeed,
          maxSpeed: deviceState.tripMaxSpeed || 0,
          odometerAtStart: Math.round(
            (trackerState.tripOdometerStart || 0) +
              (trackerState.odometerOffset || 0),
          ),
        };
      }

      const event: ITrackerStateChangedEvent = {
        trackerId: position.deviceId,
        deviceId: position.deviceId,
        previousState: result.previousState as 'STOPPED' | 'IDLE' | 'MOVING',
        currentState: result.newState as 'STOPPED' | 'IDLE' | 'MOVING',
        timestamp: new Date(position.timestamp).toISOString(),
        reason: result.reason,
        odometer: odometerInfo,
        lastPosition: {
          timestamp: new Date(position.timestamp).toISOString(),
          latitude: position.latitude,
          longitude: position.longitude,
          speed: position.speed,
          ignition: position.ignition,
          heading: position.heading,
          altitude: position.altitude,
          age,
        },
        currentTrip: currentTripInfo,
      };

      await this.eventPublisher.publishTrackerStateChanged(event);

      // Sincronizar el estado de movimiento al TrackerState
      // Esto permite que getTrackerStatus() retorne el estado correcto
      await this.trackerState.updateMotionState(
        position.deviceId,
        result.newState as 'STOPPED' | 'MOVING' | 'IDLE',
        position.timestamp,
      );
    } catch (error) {
      this.logger.error(
        `Error publishing state change event for ${position.deviceId}`,
        error.stack,
      );
    }
  }

  /**
   * Calcula velocidad promedio
   */
  private calculateAvgSpeed(
    distanceMeters: number,
    durationSeconds: number,
  ): number {
    if (durationSeconds === 0) return 0;
    // (metros / segundos) * 3.6 = km/h
    return Math.round((distanceMeters / durationSeconds) * 3.6);
  }

  /**
   * Actualiza el timestamp updated_at del trip en la BD (con throttling)
   * Permite que el cleanup detecte trips huérfanos cuando el tracker deja de reportar
   */
  private async updateTripTimestamp(
    tripId: string | undefined,
    position?: IPositionEvent,
    estado?: IDeviceMotionState,
  ): Promise<void> {
    if (!tripId) return;

    try {
      const now = Date.now();
      const lastUpdate = this.lastTripUpdateTime.get(tripId);

      // Solo actualizar si pasaron más de 60 segundos desde el último update
      if (!lastUpdate || now - lastUpdate > this.TRIP_UPDATE_THROTTLE_MS) {
        const avance = position
          ? await this.avanceDelTrip(tripId, position, estado)
          : undefined;
        await this.tripRepository.touchTrip(tripId, avance);
        this.lastTripUpdateTime.set(tripId, now);
        this.logger.debug(
          `Updated trip ${tripId} timestamp (last update was ${lastUpdate ? Math.round((now - lastUpdate) / 1000) : 'never'}s ago)`,
        );
      }
    } catch (error) {
      // No lanzar error, solo loguearlo - no queremos que falle el procesamiento de posiciones
      this.logger.error(
        `Error updating trip timestamp for ${tripId}: ${error.message}`,
      );
    }
  }

  /**
   * Avance del trip en curso para persistir con su heartbeat.
   *
   * La distancia sale del odómetro del TrackerState (total − inicio del trip),
   * igual que al cerrar el trip normalmente, para que el valor parcial y el
   * final se midan con la misma vara. Si el TrackerState no corresponde a este
   * trip (se reseteó o ya apunta a otro), se usa lo que acumuló la máquina de
   * estados. Sin ninguna de las dos fuentes no se guarda avance: mejor no
   * escribir nada que escribir un 0 que pise un valor bueno.
   */
  private async avanceDelTrip(
    tripId: string,
    position: IPositionEvent,
    estado?: IDeviceMotionState,
  ): Promise<IAvanceTrip | undefined> {
    const tracker = await this.trackerState.getState(position.deviceId);

    let distancia: number | undefined;
    let maxima: number | undefined;
    if (
      tracker &&
      tracker.currentTripId === tripId &&
      tracker.tripOdometerStart !== undefined
    ) {
      distancia = Math.max(0, tracker.totalOdometer - tracker.tripOdometerStart);
      maxima = tracker.tripMaxSpeed;
    } else if (estado?.currentTripId === tripId && estado.tripDistance != null) {
      distancia = estado.tripDistance;
      maxima = estado.tripMaxSpeed;
    }
    if (distancia === undefined) return undefined;

    const avance: IAvanceTrip = {
      distance: Math.round(distancia),
      max_speed: Math.round(maxima ?? 0),
      end_lat: position.latitude,
      end_lon: position.longitude,
    };

    // Duración y promedio sólo si se conoce el inicio: un promedio calculado
    // contra una duración inventada sería peor que no tenerlo.
    const inicio =
      estado?.currentTripId === tripId ? estado.tripStartTime : undefined;
    if (inicio !== undefined) {
      const duracion = Math.max(
        0,
        Math.round((position.timestamp - inicio) / 1000),
      );
      avance.duration = duracion;
      avance.avg_speed = this.calculateAvgSpeed(distancia, duracion);
    }
    return avance;
  }

  /**
   * Actualiza el timestamp updated_at del stop en la BD (con throttling).
   * Mantiene "viva" la parada en curso para que el orphan cleanup NO la cierre como
   * huérfana mientras el tracker sigue reportando (vehículo estacionado pero device vivo).
   * Si el tracker deja de reportar, updated_at deja de avanzar y el cleanup la cierra
   * correctamente al último heartbeat.
   */
  private async updateStopTimestamp(
    stopId: string | undefined,
    ignitionOnSeconds?: number | null,
  ): Promise<void> {
    if (!stopId) return;

    try {
      const now = Date.now();
      const lastUpdate = this.lastStopUpdateTime.get(stopId);

      // Solo actualizar si pasaron más de 60 segundos desde el último update
      if (!lastUpdate || now - lastUpdate > this.TRIP_UPDATE_THROTTLE_MS) {
        await this.stopRepository.touchStop(stopId, ignitionOnSeconds);
        this.lastStopUpdateTime.set(stopId, now);
        this.logger.debug(
          `Updated stop ${stopId} timestamp (last update was ${lastUpdate ? Math.round((now - lastUpdate) / 1000) : 'never'}s ago)`,
        );
      }
    } catch (error) {
      // No lanzar error, solo loguearlo - no queremos que falle el procesamiento de posiciones
      this.logger.error(
        `Error updating stop timestamp for ${stopId}: ${error.message}`,
      );
    }
  }

  /**
   * Segundos con motor encendido a publicar para una parada: null si el device no está en
   * modo ignición (no se sabe), redondeado y sin pasarse de la duración si se conoce.
   */
  private ignitionOnSeconds(
    tracked: boolean | undefined,
    seconds: number | undefined,
    maxSeconds?: number,
  ): number | null {
    if (!tracked) return null;
    const s = Math.max(0, Math.round(seconds ?? 0));
    return maxSeconds !== undefined ? Math.min(s, Math.max(0, maxSeconds)) : s;
  }

  /**
   * Obtiene métricas de procesamiento
   */
  getMetrics() {
    return {
      processedCount: this.processedCount,
      errorCount: this.errorCount,
    };
  }
}
