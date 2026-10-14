function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function isDbConnectionError(error) {
    const text = [
        error?.name,
        error?.message,
        error?.parent?.message,
        error?.original?.message,
        error?.code,
    ].filter(Boolean).join(" ");

    return error?.name === "SequelizeConnectionError" ||
        error?.name === "SequelizeConnectionAcquireTimeoutError" ||
        /timeout expired/i.test(text) ||
        /operation timeout/i.test(text) ||
        /connection.*timeout/i.test(text) ||
        /Connection terminated/i.test(text) ||
        /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE/i.test(text);
}

async function retryTransientDbOperation(operation, options = {}) {
    const {
        label = "db operation",
        retries = 2,
        delayMs = 500,
        maxDelayMs = 2000,
        logger = console,
    } = options;

    let lastError;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
        try {
            return await operation();
        } catch (error) {
            lastError = error;
            if (!isDbConnectionError(error) || attempt >= retries) {
                throw error;
            }

            const waitMs = Math.min(maxDelayMs, delayMs * Math.pow(2, attempt));
            logger.warn?.(
                `[DB Retry] ${label} failed with transient DB error (${error.message}). ` +
                `Retrying ${attempt + 1}/${retries} after ${waitMs}ms.`
            );
            await sleep(waitMs);
        }
    }

    throw lastError;
}

function getDbBusyPayload(error) {
    return {
        success: false,
        error: "Database is temporarily busy. Please retry in a moment.",
        detail: error?.message || "Database timeout",
        retryable: true,
    };
}

module.exports = {
    getDbBusyPayload,
    isDbConnectionError,
    retryTransientDbOperation,
};
