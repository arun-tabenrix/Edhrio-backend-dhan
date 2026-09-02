const smartApi = require("./smartApi");
const fs = require("fs");
const path = require("path");
const TOKEN_FILE = path.join(__dirname, "../angel_token.json");

let loginPromise = null;

async function login(force = false) {
  if (loginPromise) {
    return loginPromise;
  }

  loginPromise = (async () => {
    const clientId = process.env.DHAN_CLIENT_ID || "YOUR_DHAN_CLIENT_ID";
    const accessToken = process.env.DHAN_ACCESS_TOKEN || "YOUR_DHAN_ACCESS_TOKEN";

    if (!clientId || clientId === "YOUR_DHAN_CLIENT_ID" || !accessToken || accessToken === "YOUR_DHAN_ACCESS_TOKEN") {
      console.warn("[Dhan Auth] ⚠️ Warning: Dhan credentials are not updated in .env file yet.");
    }

    try {
      smartApi.setAccessToken(accessToken);
      
      const loginData = {
        status: true,
        message: "SUCCESS",
        data: {
          jwtToken: accessToken,
          feedToken: "mock-feed-token",
          timestamp: Date.now()
        }
      };

      fs.writeFileSync(TOKEN_FILE, JSON.stringify(loginData.data, null, 2));
      console.log("[Dhan Auth] Mock Dhan session created successfully using env access token.");
      return loginData;
    } catch (err) {
      console.error("[Dhan Auth] Login setup failed:", err.message);
      return { status: false, message: err.message };
    } finally {
      loginPromise = null;
    }
  })();

  return loginPromise;
}

module.exports = { login };
