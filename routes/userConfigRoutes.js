'use strict';

const express = require('express');
const router = express.Router();
const {
  getUserConfig,
  patchUserConfig,
} = require('../controllers/userConfigController');

// NOTE: Temporarily using :user_id in route params instead of authMiddleware
// for development/Postman testing. Re-enable authMiddleware before production.
router.get('/:user_id', getUserConfig);
router.patch('/:user_id', patchUserConfig);

module.exports = router;
