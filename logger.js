const WARNING_INTERVAL_MS = 5 * 60 * 1000;
const warningTimes = new Map();
let logger = null;

export function configureLogger(value) {
	logger = value;
}

export function info(message) {
	if (logger?.log) {
		logger.log(message);
	} else {
		console.log(`[gLiveWall] ${message}`);
	}
}

export function warn(key, message) {
	const now = Date.now();
	const lastWarning = warningTimes.get(key) ?? 0;
	if (now - lastWarning < WARNING_INTERVAL_MS) {
		return;
	}
	warningTimes.set(key, now);

	if (logger?.warn) {
		logger.warn(message);
	} else {
		console.warn(`[gLiveWall] ${message}`);
	}
}

export function error(message, err = null) {
	const suffix = err ? `: ${err.message ?? err}` : '';
	if (logger?.error) {
		logger.error(`${message}${suffix}`);
	} else {
		console.error(`[gLiveWall] ${message}${suffix}`);
	}
}

export function resetLogger() {
	logger = null;
	warningTimes.clear();
}
