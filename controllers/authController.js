const bcrypt = require('bcryptjs');
const { Op } = require('sequelize');
const { User, UserConfig, sequelize } = require('../models');
const { createDefaultUserConfig } = require('../utils/userConfigSchema');
const {
  ACCESS_TOKEN_EXPIRES_IN,
  REFRESH_TOKEN_EXPIRES_IN,
  clearRefreshCookie,
  extractRefreshToken,
  hashToken,
  safeEqualHash,
  setRefreshCookie,
  signAccessToken,
  signRefreshToken,
  validatePasswordStrength,
  verifyAccessToken,
  verifyRefreshToken,
} = require('../utils/authUtils');

function isDbConnectionError(error) {
  const text = `${error?.name || ''} ${error?.message || ''} ${error?.parent?.message || ''} ${error?.original?.message || ''}`;
  return (
    error?.name === 'SequelizeConnectionError' ||
    error?.name === 'SequelizeConnectionAcquireTimeoutError' ||
    /timeout expired/i.test(text) ||
    /operation timeout/i.test(text) ||
    /connection.*timeout/i.test(text) ||
    /ECONNRESET|ECONNREFUSED|ETIMEDOUT/i.test(text)
  );
}

function sendAuthError(res, action, error) {
  console.error(`[Auth] ${action} Error:`, error);

  if (error?.name === 'SequelizeUniqueConstraintError') {
    return res.status(409).json({
      success: false,
      message: 'An account with this email or mobile already exists.',
    });
  }

  if (error?.name === 'SequelizeValidationError') {
    const msg = error.errors?.[0]?.message || 'Validation error';
    return res.status(400).json({
      success: false,
      message: msg,
    });
  }

  if (isDbConnectionError(error)) {
    return res.status(503).json({
      success: false,
      message: 'Database is temporarily busy. Please retry in a moment.',
      error: error.message,
    });
  }

  return res.status(500).json({
    success: false,
    message: 'Internal server error',
    error: error.message,
  });
}

function sanitizeUser(user) {
  return {
    id: user.id,
    firstName: user.firstName,
    lastName: user.lastName,
    email: user.email,
    mobile: user.mobile !== undefined && user.mobile !== null ? String(user.mobile) : null,
    verified: user.verified,
  };
}

// REGISTER
const register = async (req, res) => {
  try {
    const { firstName, lastName, email, password, mobile } = req.body || {};

    const cleanFirstName = typeof firstName === 'string' ? firstName.trim() : '';
    const cleanLastName = typeof lastName === 'string' ? lastName.trim() : '';
    const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
    const cleanMobile =
      mobile !== undefined && mobile !== null && String(mobile).trim() !== ''
        ? String(mobile).trim()
        : null;

    if (!cleanFirstName || !cleanLastName || !cleanEmail || !password) {
      return res.status(400).json({
        success: false,
        message: 'firstName, lastName, email, and password are required.',
      });
    }

    if (cleanMobile !== null && !/^[0-9]{10}$/.test(cleanMobile)) {
      return res.status(400).json({
        success: false,
        message: 'Mobile number must be a valid 10-digit number.',
      });
    }

    const passwordCheck = validatePasswordStrength(password);
    if (!passwordCheck.valid) {
      return res.status(400).json({
        success: false,
        message: passwordCheck.message,
        errors: passwordCheck.errors,
      });
    }

    const duplicateConditions = [{ email: cleanEmail }];
    if (cleanMobile !== null) {
      duplicateConditions.push({ mobile: cleanMobile });
    }

    const existingUser = await User.findOne({
      where: { [Op.or]: duplicateConditions },
      attributes: ['id', 'email', 'mobile'],
    });

    if (existingUser) {
      const conflictField = existingUser.email === cleanEmail ? 'email' : 'mobile number';
      return res.status(409).json({
        success: false,
        message: `User with this ${conflictField} already exists.`,
      });
    }

    const hashedPassword = await bcrypt.hash(password, 12);

    const user = await sequelize.transaction(async (transaction) => {
      const createdUser = await User.create(
        {
          firstName: cleanFirstName,
          lastName: cleanLastName,
          email: cleanEmail,
          password: hashedPassword,
          mobile: cleanMobile,
          verified: false,
        },
        { transaction }
      );

      await UserConfig.create(
        {
          userId: createdUser.id,
          ...createDefaultUserConfig(),
        },
        { transaction }
      );

      const refreshToken = signRefreshToken(createdUser);
      createdUser.refreshToken = hashToken(refreshToken);
      await createdUser.save({ transaction });

      return { createdUser, refreshToken };
    });

    const accessToken = signAccessToken(user.createdUser);
    setRefreshCookie(res, user.refreshToken);

    return res.status(201).json({
      success: true,
      message: 'Registration successful',
      data: {
        token: accessToken,
        accessToken,
        refreshToken: user.refreshToken,
        expiresIn: ACCESS_TOKEN_EXPIRES_IN,
        refreshExpiresIn: REFRESH_TOKEN_EXPIRES_IN,
        user: sanitizeUser(user.createdUser),
      },
    });
  } catch (error) {
    return sendAuthError(res, 'Register', error);
  }
};

// LOGIN
const login = async (req, res) => {
  try {
    const { email, password } = req.body || {};
    const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';

    if (!cleanEmail || !password) {
      return res.status(400).json({
        success: false,
        message: 'Email and password are required',
      });
    }

    const user = await User.findOne({ where: { email: cleanEmail } });
    if (!user) {
      return res.status(401).json({ success: false, message: 'Invalid email or password' });
    }

    const isPasswordValid = await bcrypt.compare(password, user.password);
    if (!isPasswordValid) {
      return res.status(401).json({ success: false, message: 'Invalid email or password' });
    }

    const accessToken = signAccessToken(user);
    const refreshToken = signRefreshToken(user);

    await user.update({ refreshToken: hashToken(refreshToken) });
    setRefreshCookie(res, refreshToken);

    return res.json({
      success: true,
      message: 'Login successful',
      data: {
        // token: accessToken,
        accessToken,
        refreshToken,
        expiresIn: ACCESS_TOKEN_EXPIRES_IN,
        refreshExpiresIn: REFRESH_TOKEN_EXPIRES_IN,
        user: sanitizeUser(user),
      },
    });
  } catch (error) {
    return sendAuthError(res, 'Login', error);
  }
};

// REFRESH ACCESS TOKEN (with refresh token rotation & reuse detection)
const refreshAccessToken = async (req, res) => {
  try {
    const incomingRefreshToken = extractRefreshToken(req);
    if (!incomingRefreshToken) {
      return res.status(401).json({
        success: false,
        code: 'REFRESH_TOKEN_MISSING',
        message: 'Refresh token is required.',
      });
    }

    let decoded;
    try {
      decoded = verifyRefreshToken(incomingRefreshToken);
    } catch (err) {
      clearRefreshCookie(res);
      if (err.name === 'TokenExpiredError') {
        return res.status(401).json({
          success: false,
          code: 'REFRESH_TOKEN_EXPIRED',
          message: 'Refresh token expired. Please login again.',
        });
      }
      return res.status(401).json({
        success: false,
        code: 'INVALID_REFRESH_TOKEN',
        message: 'Invalid refresh token.',
      });
    }

    const user = await User.findByPk(decoded.id);
    if (!user || !user.refreshToken) {
      clearRefreshCookie(res);
      return res.status(401).json({
        success: false,
        code: 'REFRESH_TOKEN_REVOKED',
        message: 'Session is no longer active. Please login again.',
      });
    }

    const incomingHash = hashToken(incomingRefreshToken);
    if (!safeEqualHash(incomingHash, user.refreshToken)) {
      // Reuse of an old rotated refresh token detected: revoke active session
      await user.update({ refreshToken: null });
      clearRefreshCookie(res);
      return res.status(401).json({
        success: false,
        code: 'REFRESH_TOKEN_REUSED',
        message: 'Refresh token reuse detected. Please login again.',
      });
    }

    const accessToken = signAccessToken(user);
    const newRefreshToken = signRefreshToken(user);
    await user.update({ refreshToken: hashToken(newRefreshToken) });
    setRefreshCookie(res, newRefreshToken);

    return res.json({
      success: true,
      message: 'Token refreshed successfully',
      data: {
        // token: accessToken,
        accessToken,
        refreshToken: newRefreshToken,
        expiresIn: ACCESS_TOKEN_EXPIRES_IN,
        refreshExpiresIn: REFRESH_TOKEN_EXPIRES_IN,
      },
    });
  } catch (error) {
    return sendAuthError(res, 'RefreshToken', error);
  }
};

// LOGOUT
const logout = async (req, res) => {
  try {
    let targetUserId = null;

    const incomingRefreshToken = extractRefreshToken(req);
    if (incomingRefreshToken) {
      try {
        const decoded = verifyRefreshToken(incomingRefreshToken);
        targetUserId = decoded.id;
      } catch (_) {
        // Ignore invalid/expired token during logout, still clear cookie
      }
    }

    if (!targetUserId && req.headers?.authorization?.startsWith('Bearer ')) {
      try {
        const accessDecoded = verifyAccessToken(req.headers.authorization.split(' ')[1]);
        targetUserId = accessDecoded.id;
      } catch (_) {
        // Ignore expired access token during logout
      }
    }

    if (targetUserId) {
      await User.update({ refreshToken: null }, { where: { id: targetUserId } });
    }

    clearRefreshCookie(res);
    return res.json({ success: true, message: 'Logged out successfully' });
  } catch (error) {
    return sendAuthError(res, 'Logout', error);
  }
};

// CHANGE PASSWORD
const changePassword = async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body || {};
    if (!currentPassword || !newPassword) {
      return res.status(400).json({
        success: false,
        message: 'currentPassword and newPassword are required.',
      });
    }

    const passwordCheck = validatePasswordStrength(newPassword);
    if (!passwordCheck.valid) {
      return res.status(400).json({
        success: false,
        message: passwordCheck.message,
        errors: passwordCheck.errors,
      });
    }

    const user = await User.findByPk(req.user.id);
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found.' });
    }

    const isCurrentValid = await bcrypt.compare(currentPassword, user.password);
    if (!isCurrentValid) {
      return res.status(401).json({ success: false, message: 'Current password is incorrect.' });
    }

    const hashedPassword = await bcrypt.hash(newPassword, 12);
    const accessToken = signAccessToken(user);
    const refreshToken = signRefreshToken(user);

    await user.update({
      password: hashedPassword,
      refreshToken: hashToken(refreshToken),
    });
    setRefreshCookie(res, refreshToken);

    return res.json({
      success: true,
      message: 'Password updated successfully.',
      data: {
        token: accessToken,
        accessToken,
        refreshToken,
        expiresIn: ACCESS_TOKEN_EXPIRES_IN,
        refreshExpiresIn: REFRESH_TOKEN_EXPIRES_IN,
      },
    });
  } catch (error) {
    return sendAuthError(res, 'ChangePassword', error);
  }
};

// GET PROFILE (me)
const getProfile = async (req, res) => {
  try {
    const user = await User.findByPk(req.user.id, {
      attributes: { exclude: ['password', 'otp', 'refreshToken'] },
    });
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });

    return res.json({ success: true, data: user });
  } catch (error) {
    return sendAuthError(res, 'GetProfile', error);
  }
};

module.exports = {
  register,
  login,
  refreshAccessToken,
  logout,
  changePassword,
  getProfile,
};
