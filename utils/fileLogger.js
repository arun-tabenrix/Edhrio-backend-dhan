const fs = require('fs');
const path = require('path');

// Ensure logs directory exists
const logsDir = path.join(__dirname, '..', 'logs');
if (!fs.existsSync(logsDir)) {
    fs.mkdirSync(logsDir, { recursive: true });
}

const combinedLogPath = path.join(logsDir, 'combined.log');
const errorLogPath = path.join(logsDir, 'error.log');

const combinedStream = fs.createWriteStream(combinedLogPath, { flags: 'a' });
const errorStream = fs.createWriteStream(errorLogPath, { flags: 'a' });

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

// Override console methods globally to route logs into log files
console.log = function (...args) {
    const formatted = formatLogMessage('INFO', args);
    combinedStream.write(formatted);
    originalLog.apply(console, args);
};

console.info = function (...args) {
    const formatted = formatLogMessage('INFO', args);
    combinedStream.write(formatted);
    originalInfo.apply(console, args);
};

console.warn = function (...args) {
    const formatted = formatLogMessage('WARN', args);
    combinedStream.write(formatted);
    originalWarn.apply(console, args);
};

console.error = function (...args) {
    const formatted = formatLogMessage('ERROR', args);
    combinedStream.write(formatted);
    errorStream.write(formatted);
    originalError.apply(console, args);
};

module.exports = {
    combinedLogPath,
    errorLogPath
};
