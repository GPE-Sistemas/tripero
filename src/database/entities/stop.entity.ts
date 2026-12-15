import {
  Entity,
  PrimaryColumn,
  Column,
  Index,
  CreateDateColumn,
} from 'typeorm';

@Entity('stops')
@Index(['trip_id', 'start_time'])
@Index(['id_activo', 'start_time'])
// Para consultas de solapamiento por rango: el predicado selectivo es
// end_time >= fromDate (la ventana), no start_time (que con start_time <= now
// matchea TODO el histórico del activo). Sin este índice la query escanea todas
// las paradas del vehículo.
@Index(['id_activo', 'end_time'])
@Index(['start_time'])
@Index(['id', 'id_activo']) // Para búsquedas por ID + validación de device
export class Stop {
  @PrimaryColumn({ type: 'varchar', length: 255 })
  id: string;

  @Column({ type: 'varchar', length: 255, name: 'trip_id', nullable: true })
  @Index()
  trip_id: string | null;

  @Column({ type: 'varchar', length: 255, name: 'id_activo' })
  @Index()
  id_activo: string;

  @Column({ type: 'timestamptz', name: 'start_time' })
  start_time: Date;

  @Column({ type: 'timestamptz', name: 'end_time', nullable: true })
  end_time: Date | null;

  @Column({ type: 'int', default: 0 })
  duration: number;

  @Column({ type: 'float8', name: 'latitude' })
  latitude: number;

  @Column({ type: 'float8', name: 'longitude' })
  longitude: number;

  // Dirección geocodificada al crear el stop (evita geocodificar en cada lectura).
  @Column({ type: 'text', name: 'address', nullable: true })
  address: string | null;

  @Column({ type: 'text', name: 'reason', default: 'ignition_off' })
  reason: string; // 'ignition_off' | 'no_movement' | 'parking'

  // Segundos con el motor encendido durante la parada. `reason` sólo dice cómo empezó la
  // parada; esto dice cuánto estuvo encendido de verdad. null = sin dato (paradas anteriores
  // a este campo, o device sin sensor de ignición).
  @Column({ type: 'int', name: 'ignition_on_seconds', nullable: true })
  ignition_on_seconds: number | null;

  @Column({ type: 'float8', name: 'start_odometer', nullable: true })
  start_odometer: number | null;

  @Column({ type: 'float8', name: 'end_odometer', nullable: true })
  end_odometer: number | null;

  @Column({ type: 'boolean', name: 'is_active', default: true })
  @Index()
  is_active: boolean;

  @Column({ type: 'jsonb', nullable: true })
  metadata: Record<string, any> | null;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  created_at: Date;

  @Column({
    type: 'timestamptz',
    name: 'updated_at',
    default: () => 'CURRENT_TIMESTAMP',
  })
  updated_at: Date;
}
