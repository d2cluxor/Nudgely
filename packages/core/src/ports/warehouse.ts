import type {
  BigQueryConfig,
  ExportRow,
  S3Config,
  S3Credentials,
  ServiceAccountKey,
  Watermark,
  WarehouseTable,
} from '../warehouse';

/**
 * Warehouse destinations (H4): BigQuery, Amazon S3 / S3-compatible (Cloudflare R2), and a
 * sandbox that writes to a local folder for tests and local runs. Implementations live in
 * packages/adapters/src/warehouse.ts.
 */
export type WarehouseTarget =
  | { destination: 's3'; config: S3Config; credentials: S3Credentials }
  | { destination: 'bigquery'; config: BigQueryConfig; credentials: ServiceAccountKey };

export interface WarehouseBatch {
  table: WarehouseTable;
  rows: ExportRow[];
  /** The watermark this page started after (names the file, so a re-written page overwrites). */
  after: Watermark;
  /** Change time of the page's first row (date partition). */
  firstAt: Date;
}

export interface WarehouseWriteResult {
  rows: number;
  /** Object key (S3) or table id (BigQuery), for the run history. */
  location: string;
}

export class WarehouseError extends Error {
  constructor(
    readonly code: 'auth' | 'forbidden' | 'not_found' | 'unavailable' | 'bad_request',
    readonly retryable: boolean,
    detail?: string,
  ) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'WarehouseError';
  }
}

export interface WarehouseWriter {
  /** Cheap check that the credentials can write to the destination (one small write or read). */
  verify(): Promise<void>;
  /** Writes one page. Writing the same batch again must not create duplicates. */
  write(batch: WarehouseBatch): Promise<WarehouseWriteResult>;
}

export type WarehouseWriterFactory = (target: WarehouseTarget) => WarehouseWriter;
