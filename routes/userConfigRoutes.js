'use strict';

const express = require('express');
const router = express.Router();
const authMiddleware = require('../middleware/authMiddleware');
const {
  getUserConfig,
  patchUserConfig,
} = require('../controllers/userConfigController');

router.use(authMiddleware);

router.get('/', authMiddleware.requireSelf, getUserConfig);
router.patch('/', authMiddleware.requireSelf, patchUserConfig);
router.get('/:user_id', authMiddleware.requireSelf, getUserConfig);
router.patch('/:user_id', authMiddleware.requireSelf, patchUserConfig);

module.exports = router;
