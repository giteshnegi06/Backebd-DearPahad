// Vercel starts the API here. Everywhere else src/server.ts does.
// It only accepts an entry file that imports its framework.
import "express";

export { default } from "./src/vercel.js";
