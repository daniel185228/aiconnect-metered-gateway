export type LogFields = Record<string, unknown>;

export interface Logger {
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
}

export function createJsonLogger(options: { silent?: boolean } = {}): Logger {
  const silent = options.silent ?? false;

  const emit = (
    level: 'info' | 'warn' | 'error',
    msg: string,
    fields?: LogFields,
  ): void => {
    if (silent) return;
    const payload = JSON.stringify({
      ts: new Date().toISOString(),
      level,
      msg,
      ...fields,
    });
    if (level === 'error') {
      process.stderr.write(`${payload}\n`);
    } else {
      process.stdout.write(`${payload}\n`);
    }
  };

  return {
    info: (msg, fields) => emit('info', msg, fields),
    warn: (msg, fields) => emit('warn', msg, fields),
    error: (msg, fields) => emit('error', msg, fields),
  };
}
