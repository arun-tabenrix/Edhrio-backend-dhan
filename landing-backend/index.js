'use strict';
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env'), override: true });
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const { initLandingDb } = require('./db');

const marketRoutes = require('./routes/marketRoutes');
const { startLocalLandingSchedulers } = require('./services/landingLocalSync');

const app = express();
const PORT = process.env.PORT || 4001;

// 1. Security Headers
app.use(helmet());

// 2. CORS Handling
const rawOrigins = process.env.ALLOWED_ORIGINS || 'https://www.edhrio.com,https://edhrio.com,http://localhost:3000,http://localhost:5173';
const allowedOrigins = rawOrigins.split(',').map(o => o.trim());

const corsOptions = {
    origin: (origin, callback) => {
        if (!origin) return callback(null, true); // Allow mobile / curl / server-to-server
        const isAllowed = allowedOrigins.includes(origin) ||
            /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);

        if (isAllowed) {
            callback(null, true);
        } else {
            callback(new Error(`CORS blocked for origin: ${origin}`));
        }
    },
    credentials: true,
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With']
};
app.use(cors(corsOptions));

// 3. Body Parsers
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

// 4. Rate Limiting Protection
// General API rate limiter (prevents DDoS on market data)
const generalLimiter = rateLimit({
    windowMs: 60 * 1000, // 1 minute
    max: 120, // 120 requests per minute per IP
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Too many requests. Please slow down.' }
});

// 5. Mount Routes
app.use('/api/market', generalLimiter, marketRoutes);

// 6. Health & Status Check
app.get('/health', (req, res) => {
    res.json({
        status: 'ok',
        service: 'klypto-landing-backend',
        timestamp: new Date().toISOString(),
        port: PORT
    });
});

app.get('/', (req, res) => {
    res.send('Klypto Landing Page API Service is running.');
});

// 7. Start Server
async function start() {
    try {
        await initLandingDb();
        startLocalLandingSchedulers();

        app.listen(PORT, '0.0.0.0', () => {
            console.log(`\n======================================================`);
            console.log(`KLYPTO LANDING API RUNNING ON PORT: ${PORT}`);
            console.log(`------------------------------------------------------`);
            console.log(`HEALTH:        http://localhost:${PORT}/health`);
            console.log(`NEWS:          http://localhost:${PORT}/api/market/news`);
            console.log(`MOVERS:        http://localhost:${PORT}/api/market/movers`);
            console.log(`======================================================\n`);
        });
    } catch (err) {
        console.error('[LandingBackend] Startup failure:', err);
        process.exit(1);
    }
}

start();
