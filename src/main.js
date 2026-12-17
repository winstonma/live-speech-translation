import "./input.css";
import { GoogleGenAI } from "@google/genai";
import workletCode from "./pcm-capture.mjs?raw";
import { createSessionController } from "./session.js";
import { createUI } from "./ui.js";

const ui = createUI();
const session = createSessionController({ ui, GoogleGenAI, workletCode });
ui.bindSession(session);
