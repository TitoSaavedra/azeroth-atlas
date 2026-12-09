import type { LogRecord, LogSink } from '../core/logger.js';
import { toJsonLine } from './format.js';

/**
 * Creates a sink that writes each record as one JSON line to the matching console method. Used as the production
 * destination and as the development mirror (design section 20.9).
 *
 * @returns The console sink.
 */
export function createConsoleSink(): LogSink {
  return {
    write(record: LogRecord): void {
      const line = toJsonLine(record);
      switch (record.level) {
        case 'debug':
          console.debug(line);
          return;
        case 'info':
          console.info(line);
          return;
        case 'warn':
          console.warn(line);
          return;
        case 'error':
          console.error(line);
          return;
      }
    },
  };
}
