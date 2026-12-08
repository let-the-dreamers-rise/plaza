// Vercel entry: the whole feed (API + static page) is one Express app.
const { fromEnv } = require("../server/feed");
module.exports = fromEnv().app;
