const { verifyAccessToken } = require('../utils/authUtils');

const authMiddleware = (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({
        success: false,
        code: 'NO_TOKEN',
        message: 'Access denied. No token provided.',
      });
    }

    const token = authHeader.split(' ')[1];
    if (!token) {
      return res.status(401).json({
        success: false,
        code: 'NO_TOKEN',
        message: 'Access denied. No token provided.',
      });
    }

    const decoded = verifyAccessToken(token);
    req.user = decoded; // { id, sub, type, iat, exp }
    return next();
  } catch (error) {
    if (error.name === 'TokenExpiredError') {
      return res.status(401).json({
        success: false,
        code: 'TOKEN_EXPIRED',
        message: 'Access token expired. Please refresh your token.',
      });
    }
    return res.status(401).json({
      success: false,
      code: 'INVALID_TOKEN',
      message: 'Invalid token.',
    });
  }
};

/**
 * Ensures any explicit user_id / userId passed in params, query, or body matches the authenticated user.
 */
authMiddleware.requireSelf = (req, res, next) => {
  const authUserId = req.user?.id ? String(req.user.id).trim() : '';
  if (!authUserId) {
    return res.status(401).json({
      success: false,
      code: 'NO_TOKEN',
      message: 'Authentication required.',
    });
  }

  const candidates = [
    req.params?.user_id,
    req.params?.userId,
    req.query?.userId,
    req.body?.userId,
  ];

  for (const candidate of candidates) {
    if (candidate !== undefined && candidate !== null && String(candidate).trim() !== '') {
      if (String(candidate).trim() !== authUserId) {
        return res.status(403).json({
          success: false,
          code: 'FORBIDDEN',
          message: 'Forbidden: you can only access your own resources.',
        });
      }
    }
  }

  return next();
};

module.exports = authMiddleware;
