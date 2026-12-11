'use strict';

const express = require('express');
const router = express.Router();
const alertController = require('../controllers/alertController');
const authMiddleware = require('../middleware/authMiddleware');
const EVENTS = require('../constants/socketEvents');

const authOnly = [authMiddleware, authMiddleware.requireSelf];

// Engine diagnostics (for backend verification)
router.get('/status', alertController.getEngineStatus);

// All alert endpoints below derive userId directly from the verified JWT token
router.use(...authOnly);

// TEST TRIGGER ROUTE (emits to authenticated user's room)
router.get('/test-trigger', (req, res) => {
  const io = require('../services/socket').getIO();
  const userId = String(req.user.id);

  const testData = {
    symbol: 'ABB',
    token: '13',
    exchange: 'NSE',
    indicator: 'RSI',
    value: 50,
    operator: '>',
    triggeredValue: 55.4,
    timestamp: Date.now(),
    isTest: true,
  };

  if (io) {
    io.to(userId).emit(EVENTS.ALERT_TRIGGERED, { ...testData, userId });
    return res.json({ success: true, message: `Test Alert Sent to room ${userId}`, data: testData });
  }

  return res.status(500).json({ success: false, message: 'Socket not initialized' });
});

// =========================================================================
// TYPE 2: STOCK-SPECIFIC ALERTS (1 stock x multiple indicators)
// Registered before /:id routes so "stock" / "stocks" never match :id
// =========================================================================
router.get('/stocks', alertController.getStockAlerts);
router.post('/stock', alertController.createStockAlert);
router.patch('/stock/:stockAlertId', alertController.updateStockAlert);
router.patch('/stock/:stockAlertId/toggle', alertController.toggleStockAlert);
router.patch('/stock/:stockAlertId/stop', alertController.stopStockAlert);
router.patch('/stock/:stockAlertId/start', alertController.startStockAlert);
router.delete('/stock/:stockAlertId', alertController.deleteStockAlert);
router.patch('/stock/:stockAlertId/:id/toggle', alertController.toggleStockAlert);
router.patch('/stock/:stockAlertId/:id/stop', alertController.stopStockAlert);
router.patch('/stock/:stockAlertId/:id/start', alertController.startStockAlert);
router.delete('/stock/:stockAlertId/:id', alertController.deleteStockAlert);

// =========================================================================
// TYPE 1: WATCHLIST-WIDE ALERTS (all watchlist stocks x up to 5 indicators)
// Registered after named routes so /:id never shadows them
// =========================================================================
router.get('/', alertController.getAlerts);
router.post('/', alertController.createAlert);
router.patch('/ack', alertController.acknowledgeAlertHistory);
router.patch('/toggle', alertController.toggleAlert);
router.patch('/stop', alertController.stopAlert);
router.patch('/start', alertController.startAlert);
router.delete('/', alertController.deleteAlert);
router.patch('/:id/toggle', alertController.toggleAlert);
router.patch('/:id/stop', alertController.stopAlert);
router.patch('/:id/start', alertController.startAlert);
router.delete('/:id', alertController.deleteAlert);

module.exports = router;
