const authMiddleware = require('./authMiddleware');

module.exports = { verifyToken: authMiddleware };
