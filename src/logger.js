const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

export function createLogger(nodeId, level = 'info') {
  const threshold = LEVELS[level] ?? LEVELS.info;
  const emit = (lvl, args) => {
    if (LEVELS[lvl] < threshold) return;
    const time = new Date().toISOString().slice(11, 23);
    const line = [`${time} [${nodeId}] ${lvl.toUpperCase().padEnd(5)}`, ...args];
    (lvl === 'error' ? console.error : lvl === 'warn' ? console.warn : console.log)(...line);
  };
  return {
    debug: (...a) => emit('debug', a),
    info: (...a) => emit('info', a),
    warn: (...a) => emit('warn', a),
    error: (...a) => emit('error', a),
  };
}

export const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };
