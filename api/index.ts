// Vercel serverless entry — serves the shared Express app.
// Vercel calls the default export as the (req, res) handler; an Express
// app is a valid handler. vercel.json rewrites /, /health and /api/quote
// to this function.
import { app } from "../src/app.js";

export default app;
