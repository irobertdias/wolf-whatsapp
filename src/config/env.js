const { Client, LocalAuth, MessageMedia } = require("whatsapp-web.js");
const qrcode = require("qrcode");
const fs = require("fs");
const path = require("path");
const { execSync } = require("child_process");
const crypto = require("crypto");
require("dotenv").config();
const ROOT_DIR = path.resolve(__dirname, "../..");
const AUDIOS_DIR = process.env.AUDIOS_DIR || (process.platform === "win32" ? path.join(ROOT_DIR, "audios") : "/root/wolf-whatsapp/audios");
let nodemailer = null;
try { nodemailer = require("nodemailer"); } catch { console.warn("⚠️ nodemailer não instalado — bloco Gmail não vai funcionar. Rode: npm install nodemailer"); }
process.on("unhandledRejection", reason => console.error("⚠️ [unhandledRejection]", reason?.stack || reason));
process.on("uncaughtException", err => console.error("⚠️ [uncaughtException]", err?.stack || err));
const ctx = { Client, LocalAuth, MessageMedia, qrcode, fs, path, execSync, crypto, ROOT_DIR, AUDIOS_DIR, nodemailer };

module.exports = ctx;
