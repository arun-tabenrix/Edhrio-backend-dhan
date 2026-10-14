const fs = require('fs');
const path = require('path');

// Ensure logs directory exists
const logsDir = path.join(__dirname, '..', 'logs');
if (!fs.existsSync(logsDir)) {
    fs.mkdirSync(logsDir, { recursive: true });
}

let currentDateStr = '';
let combinedStream = null;
let errorStream = null;

/**
 * Returns today's date string in IST format (YYYY-MM-DD)
 */
function getISTDateString() {
    const now = new Date();
    const formatter = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' });
    return formatter.format(now); // e.g. "2026-09-09"
}

/**
 * Dynamically gets or rotates write streams for today's date
 */
function getLogStreams() {
    const todayStr = getISTDateString();

    // If date has changed or streams aren't initialized, rotate files
    if (todayStr !== currentDateStr) {
        currentDateStr = todayStr;

        if (combinedStream) combinedStream.end();
        if (errorStream) errorStream.end();

        const combinedLogPath = path.join(logsDir, `combined-${todayStr}.log`);
        const errorLogPath = path.join(logsDir, `error-${todayStr}.log`);

        combinedStream = fs.createWriteStream(combinedLogPath, { flags: 'a' });
        errorStream = fs.createWriteStream(errorLogPath, { flags: 'a' });
    }

    return { combinedStream, errorStream };
}

// Preserve original console methods
const originalLog = console.log;
const originalError = console.error;
const originalWarn = console.warn;
const originalInfo = console.info;

function formatLogMessage(type, args) {
    const timestamp = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
    const message = args.map(arg => {
        if (typeof arg === 'object' && arg !== null) {
            try {
                return JSON.stringify(arg, null, 2);
            } catch (e) {
                return String(arg);
            }
        }
        return String(arg);
    }).join(' ');

    return `[${timestamp}] [${type.toUpperCase()}] ${message}\n`;
}

// Override console methods globally to route logs into daily date-wise log files
console.log = function (...args) {
    const { combinedStream } = getLogStreams();
    const formatted = formatLogMessage('INFO', args);
    combinedStream.write(formatted);
    originalLog.apply(console, args);
};

console.info = function (...args) {
    const { combinedStream } = getLogStreams();
    const formatted = formatLogMessage('INFO', args);
    combinedStream.write(formatted);
    originalInfo.apply(console, args);
};

console.warn = function (...args) {
    const { combinedStream } = getLogStreams();
    const formatted = formatLogMessage('WARN', args);
    combinedStream.write(formatted);
    originalWarn.apply(console, args);
};

console.error = function (...args) {
    const { combinedStream, errorStream } = getLogStreams();
    const formatted = formatLogMessage('ERROR', args);
    combinedStream.write(formatted);
    errorStream.write(formatted);
    originalError.apply(console, args);
};

module.exports = {
    getLogStreams,
    getISTDateString
};