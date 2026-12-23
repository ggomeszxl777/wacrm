import Pino from 'pino'

const logger = Pino({
  level: (process.env.LOG_LEVEL ?? 'info') as
    | 'fatal'
    | 'error'
    | 'warn'
    | 'info'
    | 'debug'
    | 'trace',
  transport: {
    target: 'pino-pretty',
    options: {
      colorize: true,
      translateTime: 'HH:MM:ss.l',
      ignore: 'pid,hostname',
    },
  },
})

export function log(
  level: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace',
  message: string,
  error?: unknown,
) {
  if (error instanceof Error) {
    logger[level]({ err: error }, message)
  } else if (error) {
    logger[level]({ error }, message)
  } else {
    logger[level](message)
  }
}
