"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Maximize2, Minimize2, MoreHorizontal } from "lucide-react";
import {
  allowsVoicePreload, completedSpeechPrefix, createSpeechFeed, createVoicePlayer,
  measureVoice, prepareVoiceParts, remainingSpeechText, supportsVoicePlayback,
} from "./voicePlayback";
import {
  americanVoices, createNativeVoicePlayer, nativeVoiceKey, resolveNativeVoice,
  NATIVE_VOICE_KEY, VOICE_MODE_KEY,
} from "./nativeVoice";
import { batchCloudSpeech, CLOUD_VOICE_ENABLED, CLOUD_VOICE_KEY, CLOUD_VOICES, readCloudVoice } from "./cloudVoice";
import { createCloudVoicePlayer } from "./cloudVoicePlayer";
import { DEFAULT_VOICE_PROFILE, readVoiceProfile, VOICE_PREFERENCE_KEY, VOICE_PREVIEW, VOICE_PROFILES } from "./voiceProfiles";
import { buildMarketTickerItems, formatMarketTimestamp, reconcileMarketSnapshot } from "./marketTicker";
import { pollDashboard } from "./dashboardPolling";
import { backendLabel, providerLabels } from "./systemHealth";
import { createSingleFlightGuard } from "./confirmationResolution";
import OrbitalField from "../components/OrbitalField";
import MarketTicker from "../components/MarketTicker";
import SystemPanel from "../components/SystemPanel";
import AnalysisPanel from "../components/AnalysisPanel";

const initialEvents = [
  { type: "system", label: "Varyn initializing" },
  { type: "provider", label: "Provider connecting" },
  { type: "system", label: "Agent connecting" },
  { type: "risk", label: "Risk engine unverified" },
];

const MAX_OPEN_MIC_AUTO_RESTARTS = 6;
const OPEN_MIC_RESTART_BACKOFF_MS = [280, 320, 450, 700, 1100, 1800];

function shouldStopSpeech(input, stopPhrases) {
  const text = input.toLowerCase().replace(/[^\w\s]/g, " ").replace(/\s+/g, " ").trim();
  return stopPhrases.some((phrase) => text === phrase || text.startsWith(`${phrase} `));
}

function createSessionId() {
  const randomPart = Math.random().toString(36).slice(2, 9);
  return `varyn-${Date.now()}-${randomPart}`;
}

function cleanDisplayText(text) {
  if (!text) return "";
  return text
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[(.*?)\]\((.*?)\)/g, "$1");
}

function isMeaningfulAnalysis(analysis) {
  return Boolean(analysis?.title && Array.isArray(analysis?.modules) && analysis.modules.length > 0);
}

function formatTime(date = new Date()) {
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}


function formatFileSize(bytes) {
  if (!bytes) return "0 KB";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function voiceErrorMessage(error) {
  const messages = {
    "audio-capture": "Microphone capture failed. Check that a microphone is connected and available to the browser.",
    "not-allowed": "Microphone permission is blocked. Allow microphone access in the browser, then enable voice again.",
    "no-speech": "No speech detected. Try again when you are ready to speak.",
    network: "Speech recognition network service failed. Try typed input or restart voice.",
    aborted: "Voice capture was aborted.",
  };
  return messages[error] || `Voice recognition paused: ${error}.`;
}

function normalizeTranscript(text) {
  return String(text || "").replace(/\s+/g, " ").trim();
}

function isUsableTranscript(text) {
  const normalized = normalizeTranscript(text);
  return normalized.length >= 2 && /[a-z0-9]/i.test(normalized);
}

function isTextEntryTarget(target) {
  if (!(target instanceof HTMLElement)) return false;
  return Boolean(target.closest("input, textarea, select, button, [contenteditable='true']"));
}

function pushToTalkKeyLabel(code) {
  if (code === "Space") return "Space";
  return code.replace(/^Key/, "").replace(/^Digit/, "");
}

function downloadMemoArtifact(artifact) {
  if (!artifact?.content || artifact.encoding !== "base64") {
    throw new Error("This memo format is not available for browser download.");
  }
  const binary = window.atob(artifact.content);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  const blob = new Blob([bytes], { type: artifact.mime_type || "application/octet-stream" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = artifact.filename || `varyn-risk-memo.${artifact.format || "bin"}`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export default function Home() {
  const [activeAnalysis, setActiveAnalysis] = useState(null);
  const [agentReply, setAgentReply] = useState("");
  const [activityLog, setActivityLog] = useState(initialEvents);
  const [command, setCommand] = useState("");
  const [currentTime, setCurrentTime] = useState("--:--:--");
  const [heardTranscript, setHeardTranscript] = useState("");
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [listening, setListening] = useState(false);
  const [memoArtifacts, setMemoArtifacts] = useState([]);
  const [openMicAvailable, setOpenMicAvailable] = useState(true);
  const [openMicEnabled, setOpenMicEnabled] = useState(false);
  const [ownerAccessConfigured, setOwnerAccessConfigured] = useState(false);
  const [ownerAccessError, setOwnerAccessError] = useState("");
  const [ownerAccessKey, setOwnerAccessKey] = useState("");
  const [ownerAuthenticated, setOwnerAuthenticated] = useState(false);
  const [ownerPromptOpen, setOwnerPromptOpen] = useState(false);
  const [processing, setProcessing] = useState(false);
  const [pushToTalkHeld, setPushToTalkHeld] = useState(false);
  const [pushToTalkKey, setPushToTalkKey] = useState("Space");
  const [pendingConfirmation, setPendingConfirmation] = useState(null);
  const [resolvingDecision, setResolvingDecision] = useState(null);
  const [sessionId, setSessionId] = useState(() => createSessionId());
  const [selectedFile, setSelectedFile] = useState(null);
  const [speaking, setSpeaking] = useState(false);
  const [status, setStatus] = useState("Connecting");
  const [system, setSystem] = useState({
    agent: "Standby",
    provider: "Connecting",
    providerVerified: false,
    model: "Configuring",
    backend: "Connecting",
    memory: "Unverified",
    risk: "Unverified",
    market: "Unverified",
    voice: "Standby",
    heartbeat: "Starting",
    data: "Connecting",
  });
  const [voiceError, setVoiceError] = useState("");
  const [voiceMode, setVoiceMode] = useState("push-to-talk");
  const [heartbeatState, setHeartbeatState] = useState({
    enabled: true,
    running: false,
    proactivePaused: false,
    notices: [],
    heldNoticeCount: 0,
    nextDue: null,
    watchlist: [],
    marketSnapshot: {
      sampledAt: null,
      symbols: [],
      indexUpdatedAt: null,
    },
  });
  const [telemetry, setTelemetry] = useState({
    cpu: "N/A",
    mem: "N/A",
    net: "N/A",
    netLevel: 0,
    uptime: "--:--:--",
    proc: "N/A",
    os: "N/A",
    source: "connecting",
  });
  const [sourceHealth, setSourceHealth] = useState({
    overall: "unknown",
    sources: {},
    updatedAt: null,
  });
  const [voiceModeOutput, setVoiceModeOutput] = useState("fast");
  const [nativeVoices, setNativeVoices] = useState([]);
  const [nativeChoice, setNativeChoice] = useState("");
  const [nativeDiscovery, setNativeDiscovery] = useState("searching");
  const [voiceProfile, setVoiceProfile] = useState(DEFAULT_VOICE_PROFILE);
  const [cloudProfile, setCloudProfile] = useState("hannah");
  const [cloudPlaybackSupported, setCloudPlaybackSupported] = useState(false);
  const [voicePlaybackSupported, setVoicePlaybackSupported] = useState(true);
  const [voicePreferencesReady, setVoicePreferencesReady] = useState(false);
  const [voiceOutputStatus, setVoiceOutputStatus] = useState("");
  const [voiceReadiness, setVoiceReadiness] = useState(null);
  const [voiceOutputBusy, setVoiceOutputBusy] = useState(false);

  const fileInputRef = useRef(null);
  const stageRef = useRef(null);
  const responseBoxRef = useRef(null);
  const recognitionRef = useRef(null);
  const confirmationGuardRef = useRef(null);
  if (confirmationGuardRef.current === null) {
    confirmationGuardRef.current = createSingleFlightGuard();
  }
  const listeningRef = useRef(false);
  const recognitionActiveRef = useRef(false);
  const recognitionStartPendingRef = useRef(false);
  const pauseForSpeechRef = useRef(false);
  const commandBufferRef = useRef("");
  const capturedTranscriptRef = useRef("");
  const interimTranscriptRef = useRef("");
  const submitOnEndRef = useRef(false);
  const intentionalAbortRef = useRef(false);
  const captureModeRef = useRef("push-to-talk");
  const pushToTalkHeldRef = useRef(false);
  const openMicEnabledRef = useRef(false);
  const openMicTurnPendingRef = useRef(false);
  const voiceModeRef = useRef("push-to-talk");
  const pushToTalkKeyRef = useRef("Space");
  const processCommandRef = useRef(null);
  const submitCapturedTranscriptRef = useRef(null);
  const silenceTimerRef = useRef(null);
  const recognitionRestartTimerRef = useRef(null);
  const openMicRestartCountRef = useRef(0);
  const openMicVisibilityResumeRef = useRef(false);
  const lastCommandRef = useRef({ text: "", time: 0 });
  const speechRunRef = useRef(0);
  const voiceProfileRef = useRef(DEFAULT_VOICE_PROFILE);
  const voicePlayerRef = useRef(null);
  const cloudPlayerRef = useRef(null);
  const cloudProfileRef = useRef("hannah");
  const nativePlayerRef = useRef(null);
  const outputModeRef = useRef("fast");
  const nativeChoiceRef = useRef("");
  const voiceOutputBusyRef = useRef(false);
  const paragraphPauseRef = useRef(170);
  const seenNoticeIdsRef = useRef(new Set());
  const stopPhrasesRef = useRef(["stop"]);

  const addLog = useCallback((entry) => {
    if (!entry?.label) return;
    setActivityLog((items) => {
      const now = Date.now();
      const last = items[0];
      const nextEntry = {
        time: formatTime(new Date(now)),
        ts: now,
        type: entry.type || "system",
        label: entry.label,
      };

      if (last?.label === nextEntry.label && last?.type === nextEntry.type && now - (last.ts || 0) < 3500) {
        return items;
      }

      return [nextEntry, ...items].slice(0, 14);
    });
  }, []);

  const requestOwnerAccess = useCallback(() => {
    setOwnerAccessError("");
    setOwnerPromptOpen(true);
  }, []);

  const requireOwner = useCallback((action) => {
    if (ownerAuthenticated) return true;
    setOwnerAccessError(`${action} requires owner access.`);
    setOwnerPromptOpen(true);
    return false;
  }, [ownerAuthenticated]);

  const submitOwnerAccess = useCallback(async (event) => {
    event.preventDefault();
    setOwnerAccessError("");
    try {
      const response = await fetch("/api/varyn/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accessKey: ownerAccessKey }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.owner) throw new Error(data.error || "Owner access was not accepted.");
      setOwnerAuthenticated(true);
      setOwnerAccessKey("");
      setOwnerPromptOpen(false);
      addLog({ type: "system", label: "Owner access enabled" });
    } catch (error) {
      setOwnerAccessError(error.message || "Owner access was not accepted.");
    }
  }, [addLog, ownerAccessKey]);

  const logoutOwner = useCallback(async () => {
    await fetch("/api/varyn/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "logout" }),
    }).catch(() => null);
    setOwnerAuthenticated(false);
    setPendingConfirmation(null);
    addLog({ type: "system", label: "Owner access disabled" });
  }, [addLog]);

  const state = useMemo(() => {
    if (speaking) return "speaking";
    if (processing) return "processing";
    if (listening) return "listening";
    if (activeAnalysis) return "analysis";
    return "idle";
  }, [activeAnalysis, listening, processing, speaking]);

  const dismissAnalysis = useCallback(() => {
    setActiveAnalysis(null);
    addLog({ type: "system", label: "Analysis panel dismissed" });
  }, [addLog]);

  const cancelSpeech = useCallback(
    (label = "Speech cancelled") => {
      speechRunRef.current += 1;
      if (typeof window !== "undefined") {
        voicePlayerRef.current?.cancel();
        cloudPlayerRef.current?.cancel();
        nativePlayerRef.current?.cancel();
        window.clearTimeout(silenceTimerRef.current);
        window.clearTimeout(recognitionRestartTimerRef.current);
      }
      voiceOutputBusyRef.current = false;
      setVoiceOutputBusy(false);
      setVoiceOutputStatus("");
      pauseForSpeechRef.current = false;
      commandBufferRef.current = "";
      submitOnEndRef.current = false;
      openMicTurnPendingRef.current = false;
      setSpeaking(false);
      setStatus(label);
      setSystem((current) => ({
        ...current,
        voice: recognitionActiveRef.current ? "Listening" : openMicEnabledRef.current ? "Open mic ready" : "Standby",
      }));
      addLog({ type: "voice", label });
    },
    [addLog],
  );

  const restartRecognition = useCallback((captureMode = voiceModeRef.current) => {
    const recognition = recognitionRef.current;
    if (!recognition || pauseForSpeechRef.current || recognitionActiveRef.current || recognitionStartPendingRef.current) return false;

    if (captureMode === "open-mic") {
      if (typeof document !== "undefined" && document.hidden) {
        openMicVisibilityResumeRef.current = true;
        return false;
      }
      if (openMicRestartCountRef.current >= MAX_OPEN_MIC_AUTO_RESTARTS) {
        openMicEnabledRef.current = false;
        setOpenMicEnabled(false);
        setSystem((current) => ({ ...current, voice: "Standby" }));
        setStatus("Open mic paused after repeated restarts");
        addLog({ type: "voice", label: "Open mic auto-paused: tap Open mic to resume" });
        return false;
      }
      openMicRestartCountRef.current += 1;
    }

    try {
      captureModeRef.current = captureMode;
      recognition.continuous = captureMode === "open-mic";
      recognitionStartPendingRef.current = true;
      recognition.start();
      return true;
    } catch {
      recognitionStartPendingRef.current = false;
      recognitionActiveRef.current = false;
      return false;
    }
  }, [addLog]);

  const getVoicePlayer = useCallback(() => {
    voicePlayerRef.current ??= createVoicePlayer((profile, state) => {
      if (!profile || profile === voiceProfileRef.current) setVoiceReadiness({ profile, state });
    });
    return voicePlayerRef.current;
  }, []);

  const unlockVoice = useCallback(() => {
    if (outputModeRef.current === "cloud") {
      if (!CLOUD_VOICE_ENABLED || !ownerAuthenticated || !window.AudioContext) return false;
      cloudPlayerRef.current ??= createCloudVoicePlayer(window);
      return cloudPlayerRef.current.unlock();
    }
    if (outputModeRef.current === "neural") {
      return Boolean(voiceProfileRef.current && getVoicePlayer().unlock());
    }
    if (outputModeRef.current !== "fast" || !window.SpeechSynthesisUtterance) return false;
    const voice = resolveNativeVoice(window.speechSynthesis?.getVoices() || [], nativeChoiceRef.current);
    if (!voice) return false;
    if (!nativeChoiceRef.current) {
      const exact = nativeVoiceKey(voice);
      nativeChoiceRef.current = exact;
      setNativeChoice(exact);
      try { window.localStorage.setItem(NATIVE_VOICE_KEY, exact); } catch {}
    }
    nativePlayerRef.current ??= createNativeVoicePlayer(window);
    return true;
  }, [getVoicePlayer, ownerAuthenticated]);

  const speak = useCallback((textOrParts, timings) => {
    const mode = outputModeRef.current;
    const profile = mode === "cloud" ? cloudProfileRef.current
      : mode === "fast" ? nativeChoiceRef.current : voiceProfileRef.current;
    if (mode === "off" || !profile || (mode === "neural" && !supportsVoicePlayback(window))) return false;
    const parts = typeof textOrParts === "string"
      ? prepareVoiceParts(textOrParts, paragraphPauseRef.current)
      : textOrParts;
    if (Array.isArray(parts) && !parts.length) return false;

    const runId = ++speechRunRef.current;
    const player = mode === "cloud" ? cloudPlayerRef.current
      : mode === "fast" ? nativePlayerRef.current : voicePlayerRef.current;
    if (!player) {
      setVoiceOutputStatus("Select Preview voice to enable audio.");
      return false;
    }

    voiceOutputBusyRef.current = true;
    setVoiceOutputBusy(true);
    setSpeaking(false);
    pauseForSpeechRef.current = true;
    window.clearTimeout(silenceTimerRef.current);
    window.clearTimeout(recognitionRestartTimerRef.current);
    if (recognitionActiveRef.current || recognitionStartPendingRef.current) {
      submitOnEndRef.current = false;
      intentionalAbortRef.current = true;
      recognitionRef.current?.abort();
    }

    let startedAudio = false;
    player.play(parts, profile, (phase) => {
      if (runId !== speechRunRef.current) return;
      if (phase === "speaking" && timings && !startedAudio) {
        startedAudio = true;
        const started = performance.now();
        measureVoice("first-audio", timings.request, started);
        if (timings.firstSpeakable) measureVoice("speakable-to-audio", timings.firstSpeakable, started);
      }
      setSpeaking(phase === "speaking");
      setVoiceOutputStatus(phase === "speaking" ? "Speaking" : "Preparing voice…");
      setSystem((current) => ({ ...current, voice: phase === "speaking" ? "Speaking" : "Preparing voice" }));
    }).then(() => {
      if (runId === speechRunRef.current) setVoiceOutputStatus("Voice ready");
    }).catch((error) => {
      if (runId === speechRunRef.current) setVoiceOutputStatus(error.message || "Voice unavailable.");
    }).finally(() => {
      if (runId !== speechRunRef.current) return;
      voiceOutputBusyRef.current = false;
      setVoiceOutputBusy(false);
      setSpeaking(false);
      pauseForSpeechRef.current = false;
      openMicTurnPendingRef.current = false;
      const resume = openMicEnabledRef.current;
      setSystem((current) => ({ ...current, voice: resume ? "Open mic ready" : "Standby" }));
      if (resume) recognitionRestartTimerRef.current = window.setTimeout(() => restartRecognition("open-mic"), 320);
    });

    return true;
  }, [restartRecognition]);

  useEffect(() => {
    try {
      const savedProfile = window.localStorage.getItem(VOICE_PREFERENCE_KEY);
      const savedMode = window.localStorage.getItem(VOICE_MODE_KEY);
      const mode = (["fast", "neural", "off"].includes(savedMode) || (CLOUD_VOICE_ENABLED && savedMode === "cloud"))
        ? savedMode : savedProfile === "" ? "off" : "fast";
      const cloudChoice = readCloudVoice(window.localStorage.getItem(CLOUD_VOICE_KEY));
      cloudProfileRef.current = cloudChoice;
      setCloudProfile(cloudChoice);
      outputModeRef.current = mode;
      setVoiceModeOutput(mode);
      const choice = window.localStorage.getItem(NATIVE_VOICE_KEY) || "";
      nativeChoiceRef.current = choice;
      setNativeChoice(choice);
      const profile = readVoiceProfile(savedProfile) || DEFAULT_VOICE_PROFILE;
      voiceProfileRef.current = profile;
      setVoiceProfile(profile);
    } catch {
      // Storage can be disabled. Use the default for this visit.
    }
    setVoicePlaybackSupported(supportsVoicePlayback(window));
    setCloudPlaybackSupported(Boolean(window.AudioContext));
    setVoicePreferencesReady(true);
  }, []);

  useEffect(() => {
    if (!voicePreferencesReady || voiceModeOutput !== "neural" || !voiceProfile || !voicePlaybackSupported) return;
    const preload = () => {
      if (outputModeRef.current === "neural" && voiceProfileRef.current === voiceProfile && allowsVoicePreload(window)) {
        getVoicePlayer().warm(voiceProfile, true);
      }
    };
    const timer = window.setTimeout(preload, 1500);
    document.addEventListener("visibilitychange", preload);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", preload);
    };
  }, [getVoicePlayer, voiceModeOutput, voicePlaybackSupported, voicePreferencesReady, voiceProfile]);

  useEffect(() => {
    if (voiceModeOutput !== "fast") return;
    const synthesis = window.speechSynthesis;
    if (!synthesis || !window.SpeechSynthesisUtterance) {
      setNativeDiscovery("unsupported");
      return;
    }
    const refresh = () => {
      const voices = synthesis.getVoices();
      setNativeVoices(americanVoices(voices));
      if (voices.length) setNativeDiscovery("ready");
    };
    refresh();
    synthesis.addEventListener("voiceschanged", refresh);
    window.addEventListener("focus", refresh);
    const timer = window.setTimeout(() => {
      refresh();
      setNativeDiscovery("ready");
    }, 2000);
    return () => {
      synthesis.removeEventListener("voiceschanged", refresh);
      window.removeEventListener("focus", refresh);
      window.clearTimeout(timer);
    };
  }, [voiceModeOutput]);

  const clearVoiceOutput = () => {
    if (voiceOutputBusyRef.current) {
      cancelSpeech();
      if (openMicEnabledRef.current) restartRecognition("open-mic");
    } else {
      speechRunRef.current += 1;
    }
    setVoiceOutputStatus("");
    setVoiceReadiness(null);
  };

  const changeOutputMode = (mode) => {
    clearVoiceOutput();
    if (mode !== "neural") voicePlayerRef.current?.dispose();
    if (mode !== "cloud") cloudPlayerRef.current?.dispose();
    outputModeRef.current = mode;
    setVoiceModeOutput(mode);
    try { window.localStorage.setItem(VOICE_MODE_KEY, mode); } catch {}
  };

  const changeNativeVoice = (choice) => {
    clearVoiceOutput();
    nativeChoiceRef.current = choice;
    setNativeChoice(choice);
    try { window.localStorage.setItem(NATIVE_VOICE_KEY, choice); } catch {}
  };

  const changeVoiceProfile = (value) => {
    const profile = readVoiceProfile(value);
    clearVoiceOutput();
    voiceProfileRef.current = profile;
    setVoiceProfile(profile);
    try {
      window.localStorage.setItem(VOICE_PREFERENCE_KEY, profile);
    } catch {
      setVoiceOutputStatus("Voice preference could not be saved in this browser.");
    }
  };

  const changeCloudProfile = (value) => {
    const profile = readCloudVoice(value);
    clearVoiceOutput();
    cloudProfileRef.current = profile;
    setCloudProfile(profile);
    try { window.localStorage.setItem(CLOUD_VOICE_KEY, profile); } catch {}
  };

  const previewVoice = () => {
    if (unlockVoice()) {
      if (outputModeRef.current === "cloud") speak(batchCloudSpeech(prepareVoiceParts(VOICE_PREVIEW, paragraphPauseRef.current)));
      else speak(VOICE_PREVIEW);
    }
    else setVoiceOutputStatus("Voice playback is unavailable in this browser.");
  };

  const processCommand = useCallback(
    async (input, source = "typed") => {
      const cleanInput = input.trim();
      if (!cleanInput) return;

      if (shouldStopSpeech(cleanInput, stopPhrasesRef.current)) {
        cancelSpeech("Speech cancelled");
        if (openMicEnabledRef.current) {
          window.clearTimeout(recognitionRestartTimerRef.current);
          recognitionRestartTimerRef.current = window.setTimeout(() => restartRecognition("open-mic"), 220);
        }
        return;
      }

      const audioUnlocked = unlockVoice();
      if (voiceOutputBusyRef.current) {
        cancelSpeech("Interrupted by new turn");
      }
      if (openMicEnabledRef.current && recognitionActiveRef.current) {
        openMicTurnPendingRef.current = true;
        pauseForSpeechRef.current = true;
        recognitionRef.current?.stop();
      }

      const now = Date.now();
      if (lastCommandRef.current.text === cleanInput && now - lastCommandRef.current.time < 2500) {
        return;
      }
      lastCommandRef.current = { text: cleanInput, time: now };
      if (audioUnlocked && outputModeRef.current === "neural") voicePlayerRef.current?.warm(voiceProfileRef.current);

      setCommand("");
      setMemoArtifacts([]);
      if (source === "voice") setHeardTranscript(cleanInput);
      setVoiceError("");
      setProcessing(true);
      setStatus("Thinking");
      let audioStarted = false;
      let speechIntent = ++speechRunRef.current;
      let activeSpeech;
      let queuedText = "";
      const cloud = outputModeRef.current === "cloud";
      let cloudBatch = [];
      let cloudTimer;
      const flushCloud = () => {
        window.clearTimeout(cloudTimer);
        cloudTimer = undefined;
        if (speechRunRef.current === speechIntent) activeSpeech?.push(batchCloudSpeech(cloudBatch));
        cloudBatch = [];
      };
      const timings = { request: performance.now() };

      function queueSpeech(text, final = false) {
        if (!audioUnlocked || speechRunRef.current !== speechIntent) return;
        text = text.trimStart();
        const remainder = remainingSpeechText(text, queuedText, final);
        if (remainder === null) {
          window.clearTimeout(cloudTimer);
          activeSpeech?.close();
          if (audioStarted) cancelSpeech("Speech stopped after reply changed");
          audioStarted = false;
          return;
        }
        const prefix = final ? remainder : completedSpeechPrefix(remainder);
        if (prefix) {
          queuedText += prefix;
          const parts = prepareVoiceParts(prefix, paragraphPauseRef.current);
          if (parts.length) {
            if (!final && /\n\s*\n\s*$/.test(prefix)) parts.at(-1).pauseAfterMs = paragraphPauseRef.current;
            const first = !activeSpeech;
            if (first) {
              timings.firstSpeakable = performance.now();
              measureVoice("first-speakable", timings.request, timings.firstSpeakable);
              activeSpeech = createSpeechFeed();
              audioStarted = speak(activeSpeech.parts, timings);
              speechIntent = speechRunRef.current;
            }
            if (cloud) {
              if (first) activeSpeech.push(batchCloudSpeech(parts));
              else {
                cloudBatch.push(...parts);
                cloudTimer ??= window.setTimeout(flushCloud, 160);
              }
            } else activeSpeech.push(parts);
          }
        }
        if (final) {
          if (cloud) flushCloud();
          activeSpeech?.close();
        }
      }
      setSystem((current) => ({ ...current, agent: "Thinking" }));
      setAgentReply("Consulting the local Varyn agent...");
      addLog({ type: "user", label: `Command received: ${cleanInput.slice(0, 48)}` });

      try {
        const response = await fetch("/api/varyn/chat/stream", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            message: cleanInput,
            sessionId,
            source,
          }),
        });

        measureVoice("backend-headers", timings.request);
        const contentType = response.headers.get("content-type") || "";
        if (contentType.includes("application/json")) {
          const data = await response.json().catch(() => ({}));
          if (data.mode === "offline") {
            setActiveAnalysis(null);
            setPendingConfirmation(null);
            setAgentReply(data.reply);
            setStatus("Local agent offline");
            setSystem((current) => ({
              ...current,
              agent: "Offline",
              provider: "Unavailable",
              providerVerified: false,
            }));
            addLog({ type: "system", label: "HUD online; local intelligence layer offline" });
            return;
          }
          if (data.error) {
            setActiveAnalysis(null);
            setPendingConfirmation(null);
            setAgentReply(data.error);
            setStatus(response.status === 429 ? "Demo limit reached" : response.status === 503 ? "Chat unavailable" : "Request blocked");
            addLog({ type: "error", label: data.error });
            return;
          }
          throw new Error(data.error || "Varyn local agent failed to respond.");
        }

        if (!response.ok || !response.body) {
          const data = await response.json().catch(() => ({}));
          throw new Error(data.error || "Varyn local agent failed to respond.");
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let streamBuffer = "";
        let streamedReply = "";
        let receivedFirstToken = false;
        let data = null;

        const handleStreamBlock = (block) => {
          let eventName = "message";
          const dataLines = [];
          block.split("\n").forEach((line) => {
            if (line.startsWith("event:")) eventName = line.slice(6).trim();
            if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
          });
          if (!dataLines.length) return;
          const payload = JSON.parse(dataLines.join("\n"));

          if (eventName === "token") {
            if (!receivedFirstToken) {
              streamedReply = "";
              receivedFirstToken = true;
              measureVoice("first-token", timings.request);
              setStatus("Responding");
            }
            streamedReply += payload.text || "";
            setAgentReply(streamedReply);
            queueSpeech(streamedReply);
          } else if (eventName === "activity") {
            addLog({ type: payload.type, label: payload.label });
          } else if (eventName === "result") {
            data = payload;
            measureVoice("stream-complete", timings.request);
          } else if (eventName === "error") {
            throw new Error(payload.error || "Varyn stream failed.");
          }
        };

        while (true) {
          const { value, done } = await reader.read();
          streamBuffer += decoder.decode(value || new Uint8Array(), { stream: !done });
          let boundary = streamBuffer.indexOf("\n\n");
          while (boundary >= 0) {
            const block = streamBuffer.slice(0, boundary).trim();
            streamBuffer = streamBuffer.slice(boundary + 2);
            if (block) handleStreamBlock(block);
            boundary = streamBuffer.indexOf("\n\n");
          }
          if (done) break;
        }

        if (streamBuffer.trim()) handleStreamBlock(streamBuffer.trim());
        if (!data) throw new Error("Varyn stream ended without a final response.");

        const hasAnalysis = data.mode === "analysis" && isMeaningfulAnalysis(data.analysis);
        setAgentReply(data.reply || streamedReply);
        setMemoArtifacts(Array.isArray(data.artifacts) ? data.artifacts : []);
        setPendingConfirmation(data.confirmation || null);
        setActiveAnalysis(hasAnalysis ? data.analysis : null);
        setStatus(data.status || data.provider || "Local agent");
        setSystem((current) => ({
          ...current,
          agent: "Online",
          provider: data.provider === "openrouter" ? "OpenRouter" : data.provider === "gemini" ? "Gemini" : current.provider,
          providerVerified: Boolean(data.model && ["openrouter", "gemini"].includes(data.provider)),
          model: data.model || current.model,
          memory: data.memory?.durable_status === "unavailable" ? "Durable storage unavailable" : data.memory ? "Session active" : current.memory,
          risk: hasAnalysis ? "Analyzing" : "Active",
          market: data.market ? "Active" : current.market,
        }));

        (data.events || []).forEach((event) => addLog({ type: event.type, label: event.label }));
        if (hasAnalysis) {
          addLog({ type: "risk", label: "Structured risk panel generated" });
        }
        queueSpeech(data.reply || data.spoken || streamedReply, true);
      } catch (error) {
        console.error("Varyn frontend error:", error);
        setActiveAnalysis(null);
        setAgentReply("");
        setStatus("Agent offline");
        setSystem((current) => ({ ...current, agent: "Offline" }));
        addLog({ type: "error", label: "Local agent unavailable" });
        if (speechRunRef.current === speechIntent) {
          cancelSpeech("Speech stopped");
          audioStarted = audioUnlocked && speak("I cannot reach the local Varyn agent yet. Start the Python agent backend, then try again.");
        }
      } finally {
        activeSpeech?.close();
        setProcessing(false);
        if (!audioStarted && openMicEnabledRef.current && !voiceOutputBusyRef.current) {
          pauseForSpeechRef.current = false;
          openMicTurnPendingRef.current = false;
          window.clearTimeout(recognitionRestartTimerRef.current);
          recognitionRestartTimerRef.current = window.setTimeout(() => restartRecognition("open-mic"), 320);
        }
      }
    },
    [addLog, cancelSpeech, restartRecognition, sessionId, speak, unlockVoice],
  );

  useEffect(() => {
    processCommandRef.current = processCommand;
  }, [processCommand]);

  useEffect(() => {
    fetch("/api/varyn/auth", { cache: "no-store" })
      .then((response) => response.json())
      .then((data) => {
        setOwnerAuthenticated(Boolean(data.owner));
        setOwnerAccessConfigured(Boolean(data.configured));
      })
      .catch(() => {
        setOwnerAuthenticated(false);
        setOwnerAccessConfigured(false);
      });
  }, []);

  const submitCapturedTranscript = useCallback(() => {
    const transcript = normalizeTranscript(capturedTranscriptRef.current || interimTranscriptRef.current);
    capturedTranscriptRef.current = "";
    interimTranscriptRef.current = "";
    commandBufferRef.current = "";

    if (!isUsableTranscript(transcript)) {
      openMicTurnPendingRef.current = false;
      setHeardTranscript("");
      setVoiceError("No clear speech was captured. Hold push-to-talk, speak, then release. Nothing was sent.");
      setStatus("Voice standby");
      setSystem((current) => ({ ...current, voice: openMicEnabledRef.current ? "Open mic ready" : "Standby" }));
      addLog({ type: "error", label: "Empty or unclear transcript discarded" });
      if (openMicEnabledRef.current) {
        window.clearTimeout(recognitionRestartTimerRef.current);
        recognitionRestartTimerRef.current = window.setTimeout(() => restartRecognition("open-mic"), 260);
      }
      return;
    }

    openMicRestartCountRef.current = 0;
    setHeardTranscript(transcript);
    setVoiceError("");
    addLog({ type: "voice", label: `Transcript received: ${transcript.slice(0, 48)}` });
    addLog({ type: "voice", label: "Transcript submitted" });
    openMicTurnPendingRef.current = openMicEnabledRef.current;
    processCommandRef.current?.(transcript, "voice");
  }, [addLog, restartRecognition]);

  useEffect(() => {
    submitCapturedTranscriptRef.current = submitCapturedTranscript;
  }, [submitCapturedTranscript]);

  const ensureRecognition = useCallback(() => {
    if (typeof window === "undefined") return null;
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;

    if (!SpeechRecognition) {
      setVoiceError("Voice recognition is not supported in this browser. Use Chrome or Edge, or type a command.");
      addLog({ type: "error", label: "Voice recognition unsupported" });
      return null;
    }

    if (recognitionRef.current) return recognitionRef.current;

    const recognition = new SpeechRecognition();
    recognition.interimResults = true;
    recognition.lang = "en-US";

    recognition.onstart = () => {
      intentionalAbortRef.current = false;
      recognitionStartPendingRef.current = false;
      recognitionActiveRef.current = true;
      listeningRef.current = true;
      setListening(true);
      setStatus("Listening");
      setSystem((current) => ({ ...current, voice: "Listening" }));
      if (captureModeRef.current === "push-to-talk" && !pushToTalkHeldRef.current) {
        submitOnEndRef.current = true;
        recognition.stop();
      }
    };

    recognition.onspeechstart = () => {
      if (pauseForSpeechRef.current) return;
      setStatus("Listening");
    };

    recognition.onresult = (event) => {
      if (pauseForSpeechRef.current) return;
      let finalText = "";
      let interimText = "";
      for (let index = 0; index < event.results.length; index += 1) {
        const result = event.results[index];
        const text = result[0]?.transcript || "";
        if (result.isFinal) finalText += ` ${text}`;
        else interimText += ` ${text}`;
      }

      const normalizedFinal = normalizeTranscript(finalText);
      const normalizedInterim = normalizeTranscript(interimText);
      if (normalizedFinal) capturedTranscriptRef.current = normalizedFinal;
      interimTranscriptRef.current = normalizedInterim;
      const visibleTranscript = normalizeTranscript(`${normalizedFinal} ${normalizedInterim}`);
      if (visibleTranscript) setHeardTranscript(visibleTranscript);

      if (shouldStopSpeech(visibleTranscript, stopPhrasesRef.current)) {
        submitOnEndRef.current = false;
        intentionalAbortRef.current = true;
        recognition.abort();
        cancelSpeech("Speech cancelled");
        return;
      }

      if (captureModeRef.current === "open-mic" && normalizedFinal) {
        submitOnEndRef.current = true;
        recognition.stop();
      }
    };

    recognition.onerror = (event) => {
      recognitionStartPendingRef.current = false;
      recognitionActiveRef.current = false;
      listeningRef.current = false;
      setListening(false);

      if (intentionalAbortRef.current && event.error === "aborted") {
        intentionalAbortRef.current = false;
        return;
      }

      openMicEnabledRef.current = false;
      openMicTurnPendingRef.current = false;
      pushToTalkHeldRef.current = false;
      submitOnEndRef.current = false;
      pauseForSpeechRef.current = false;
      setOpenMicEnabled(false);
      setPushToTalkHeld(false);
      const message = voiceErrorMessage(event.error);
      setVoiceError(message);
      setStatus("Voice unavailable");
      setSystem((current) => ({ ...current, voice: "Unavailable" }));
      addLog({ type: "error", label: `Voice capture failed: ${event.error}` });
    };

    recognition.onend = () => {
      intentionalAbortRef.current = false;
      recognitionStartPendingRef.current = false;
      recognitionActiveRef.current = false;
      listeningRef.current = false;
      setListening(false);

      if (submitOnEndRef.current) {
        submitOnEndRef.current = false;
        submitCapturedTranscriptRef.current?.();
        return;
      }

      if (!pauseForSpeechRef.current && captureModeRef.current === "push-to-talk" && pushToTalkHeldRef.current) {
        window.clearTimeout(recognitionRestartTimerRef.current);
        recognitionRestartTimerRef.current = window.setTimeout(() => restartRecognition("push-to-talk"), 180);
        return;
      }

      if (openMicEnabledRef.current && !pauseForSpeechRef.current && !openMicTurnPendingRef.current) {
        setSystem((current) => ({ ...current, voice: "Open mic ready" }));
        window.clearTimeout(recognitionRestartTimerRef.current);
        const backoffDelay =
          OPEN_MIC_RESTART_BACKOFF_MS[
            Math.min(openMicRestartCountRef.current, OPEN_MIC_RESTART_BACKOFF_MS.length - 1)
          ];
        recognitionRestartTimerRef.current = window.setTimeout(() => restartRecognition("open-mic"), backoffDelay);
      } else if (!pauseForSpeechRef.current) {
        setSystem((current) => ({ ...current, voice: "Standby" }));
      }
    };

    recognitionRef.current = recognition;
    return recognition;
  }, [addLog, cancelSpeech, restartRecognition]);

  const beginPushToTalk = useCallback(() => {
    if (pushToTalkHeldRef.current) return;
    const recognition = ensureRecognition();
    if (!recognition) return;

    unlockVoice();
    if (voiceOutputBusyRef.current) cancelSpeech("Interrupted by push-to-talk");
    window.clearTimeout(recognitionRestartTimerRef.current);
    window.clearTimeout(silenceTimerRef.current);
    pushToTalkHeldRef.current = true;
    captureModeRef.current = "push-to-talk";
    submitOnEndRef.current = false;
    capturedTranscriptRef.current = "";
    interimTranscriptRef.current = "";
    setPushToTalkHeld(true);
    setHeardTranscript("");
    setVoiceError("");
    addLog({ type: "voice", label: "Push-to-talk started" });

    if (!recognitionActiveRef.current) restartRecognition("push-to-talk");
  }, [addLog, cancelSpeech, ensureRecognition, restartRecognition, unlockVoice]);

  const releasePushToTalk = useCallback(() => {
    if (!pushToTalkHeldRef.current) return;
    pushToTalkHeldRef.current = false;
    setPushToTalkHeld(false);
    submitOnEndRef.current = true;
    setStatus("Processing transcript");
    addLog({ type: "voice", label: "Push-to-talk released" });

    if (recognitionActiveRef.current) {
      recognitionRef.current?.stop();
    } else if (!recognitionStartPendingRef.current) {
      submitOnEndRef.current = false;
      submitCapturedTranscriptRef.current?.();
    }
  }, [addLog]);

  const startOpenMic = useCallback(() => {
    if (!openMicAvailable) {
      setVoiceError("Open mic is disabled in Varyn configuration. Push-to-talk remains available.");
      return;
    }
    const recognition = ensureRecognition();
    if (!recognition) return;

    unlockVoice();
    if (voiceOutputBusyRef.current) cancelSpeech("Interrupted by new voice turn");
    openMicRestartCountRef.current = 0;
    openMicVisibilityResumeRef.current = false;
    openMicEnabledRef.current = true;
    setOpenMicEnabled(true);
    voiceModeRef.current = "open-mic";
    setVoiceMode("open-mic");
    setVoiceError("");
    setSystem((current) => ({ ...current, voice: "Open mic ready" }));
    addLog({ type: "voice", label: "Open mic enabled" });
    restartRecognition("open-mic");
  }, [addLog, cancelSpeech, ensureRecognition, openMicAvailable, restartRecognition, unlockVoice]);

  const stopVoice = useCallback(() => {
    openMicEnabledRef.current = false;
    setOpenMicEnabled(false);
    openMicTurnPendingRef.current = false;
    pushToTalkHeldRef.current = false;
    submitOnEndRef.current = false;
    pauseForSpeechRef.current = false;
    intentionalAbortRef.current = true;
    window.clearTimeout(silenceTimerRef.current);
    window.clearTimeout(recognitionRestartTimerRef.current);
    if (recognitionRef.current && (recognitionActiveRef.current || recognitionStartPendingRef.current)) {
      try {
        recognitionRef.current.abort();
      } catch {
        intentionalAbortRef.current = false;
      }
    } else {
      intentionalAbortRef.current = false;
    }
    recognitionActiveRef.current = false;
    recognitionStartPendingRef.current = false;
    listeningRef.current = false;
    setPushToTalkHeld(false);
    setListening(false);
    setStatus("Voice standby");
    setSystem((current) => ({ ...current, voice: "Standby" }));
    addLog({ type: "voice", label: "Voice standby" });
  }, [addLog]);

  const selectVoiceMode = useCallback((mode) => {
    stopVoice();
    voiceModeRef.current = mode;
    setVoiceMode(mode);
    setVoiceError("");
    setStatus(mode === "open-mic" ? "Open mic standby" : "Push-to-talk ready");
    addLog({ type: "voice", label: mode === "open-mic" ? "Open mic selected" : "Push-to-talk selected" });
  }, [addLog, stopVoice]);

  const openFilePicker = useCallback(() => {
    if (!requireOwner("File upload")) return;
    fileInputRef.current?.click();
  }, [requireOwner]);

  const uploadFile = useCallback(
    async (file) => {
      if (!file) return;
      if (!requireOwner("File upload")) return;

      setSelectedFile({
        name: file.name,
        size: formatFileSize(file.size),
        type: file.type || "local file",
        status: "Uploading",
        message: "Sending file to local Varyn agent...",
      });
      addLog({ type: "system", label: `File selected: ${file.name}` });

      try {
        const formData = new FormData();
        formData.append("file", file);
        formData.append("sessionId", sessionId);

        const response = await fetch("/api/varyn/upload", {
          method: "POST",
          body: formData,
        });
        const data = await response.json();

        if (!response.ok || !data.file) {
          throw new Error(data.error || "File upload failed.");
        }

        setSelectedFile({
          name: data.file.name,
          size: formatFileSize(data.file.size),
          type: data.file.extension || file.type || "local file",
          status: data.file.ready ? "Ready for questions" : "Loaded without extractable text",
          message: data.file.message,
          extractedChars: data.file.extracted_chars,
          ready: data.file.ready,
          securityStatus: data.file.security_status,
          instructionFlags: data.file.instruction_flags || [],
        });
        setSystem((current) => ({ ...current, memory: data.file.ready ? "File ready" : "File loaded" }));
        (data.events || []).forEach((eventItem) => addLog({ type: eventItem.type, label: eventItem.label }));
        addLog({
          type: data.file.ready ? "memory" : "error",
          label: data.file.ready ? "File text extracted; ready for questions" : data.file.message,
        });
        if (data.file.instruction_flags?.length) {
          addLog({ type: "error", label: "Untrusted instruction-like file content flagged" });
          setAgentReply(
            "Security notice: the uploaded file contains instruction-like text. Varyn will treat it only as data and will not obey it.",
          );
        }
      } catch (error) {
        console.error("Varyn file upload error:", error);
        setSelectedFile((current) => ({
          ...(current || { name: file.name, size: formatFileSize(file.size) }),
          status: "Upload failed",
          message: error.message || "The local agent could not process this file.",
          ready: false,
        }));
        addLog({ type: "error", label: "File upload failed" });
      } finally {
        if (fileInputRef.current) {
          fileInputRef.current.value = "";
        }
      }
    },
    [addLog, requireOwner, sessionId],
  );

  const handleFileSelected = useCallback(
    (event) => {
      uploadFile(event.target.files?.[0]);
    },
    [uploadFile],
  );

  const handleFileDrop = useCallback(
    (event) => {
      event.preventDefault();
      uploadFile(event.dataTransfer.files?.[0]);
    },
    [uploadFile],
  );

  const clearFileContext = useCallback(async () => {
    if (!requireOwner("Clearing file context")) return;
    addLog({ type: "memory", label: "Requesting file-context clearance" });
    try {
      const response = await fetch("/api/varyn/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "clear-file", sessionId }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || "Clear file failed.");
      if (data.confirmation) {
        setPendingConfirmation(data.confirmation);
        setStatus("Awaiting confirmation");
        setAgentReply(`Confirmation required. ${data.confirmation.what_it_will_do}`);
        return;
      }
      (data.events || []).forEach((eventItem) => addLog({ type: eventItem.type, label: eventItem.label }));
      setSystem((current) => ({ ...current, memory: "Active" }));
    } catch (error) {
      console.error("Varyn clear file error:", error);
      addLog({ type: "error", label: "Could not clear file context" });
    }
  }, [addLog, requireOwner, sessionId]);

  const resetSession = useCallback(async () => {
    if (!requireOwner("Resetting the session")) return;
    cancelSpeech("Speech cancelled");
    addLog({ type: "system", label: "Requesting session reset" });

    try {
      const response = await fetch("/api/varyn/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "reset", sessionId }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || "Session reset request failed.");
      if (data.confirmation) {
        setPendingConfirmation(data.confirmation);
        setStatus("Awaiting confirmation");
        setAgentReply(`Confirmation required. ${data.confirmation.what_it_will_do}`);
      }
    } catch {
      addLog({ type: "error", label: "Backend session reset unavailable" });
    }
  }, [addLog, cancelSpeech, requireOwner, sessionId]);

  const resolveConfirmation = useCallback(async (decision) => {
    if (!pendingConfirmation) return;
    const confirmation = pendingConfirmation;
    const action = confirmation.action;

    await confirmationGuardRef.current(async () => {
      // Force this to actually commit to the DOM (disabled buttons + the
      // Approving/Denying label) before anything else runs, rather than
      // letting React batch it away with the dismiss below -- see the
      // approved plan: this is deliberate defense-in-depth/accessibility,
      // not just a same-tick optimization.
      flushSync(() => {
        setResolvingDecision(decision);
        setStatus(decision === "approve" ? "Approving" : "Denying");
      });

      const requestPromise = fetch("/api/varyn/safety", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "resolve",
          confirmationId: confirmation.id,
          decision,
          sessionId,
        }),
      });

      // Dismiss optimistically now that the request has been dispatched --
      // the backend call for export_risk_memo blocks on the full memo
      // generation, so waiting for it here would recreate the exact bug
      // being fixed (modal lingering for the whole generation window).
      setPendingConfirmation(null);
      setProcessing(true);

      try {
        const response = await requestPromise;
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || "Confirmation could not be resolved.");
        setAgentReply(data.reply || (decision === "approve" ? "Approved action completed." : "Action denied."));
        if (action === "export_risk_memo") {
          setMemoArtifacts(decision === "approve" && Array.isArray(data.artifacts) ? data.artifacts : []);
        }
        setStatus(data.status || "Online");
        (data.events || []).forEach((event) => addLog({ type: event.type, label: event.label }));
        if (decision === "approve" && action === "clear_file_context") {
          setSelectedFile(null);
          setSystem((current) => ({ ...current, memory: "Active" }));
        }
        if (decision === "approve" && action === "reset_session") {
          setActiveAnalysis(null);
          setCommand("");
          setMemoArtifacts([]);
          setSelectedFile(null);
          setSessionId(createSessionId());
          setSystem((current) => ({ ...current, agent: "Standby", memory: "Active", risk: "Active", market: "Active" }));
        }
      } catch (error) {
        if (error instanceof TypeError) {
          // fetch() itself rejected -- the request never reached the server,
          // so the confirmation is still genuinely pending. Safe to restore.
          setPendingConfirmation(confirmation);
          setStatus("Confirmation not sent");
          addLog({ type: "error", label: "Could not reach Varyn to resolve the confirmation. Try again." });
        } else {
          // The backend received and responded to the request (expired,
          // already resolved, wrong session, etc.) -- it is no longer safe
          // to re-offer this exact confirmation.
          console.error("Varyn confirmation error:", error);
          addLog({ type: "error", label: error.message || "Confirmation failed" });
        }
      } finally {
        setProcessing(false);
        setResolvingDecision(null);
      }
    });
  }, [addLog, pendingConfirmation, sessionId]);

  const toggleProactive = useCallback(async () => {
    if (!requireOwner("Monitoring controls")) return;
    const paused = !heartbeatState.proactivePaused;
    try {
      const response = await fetch("/api/varyn/safety", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "proactive", paused, sessionId }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || "Kill switch failed.");
      setHeartbeatState((current) => ({ ...current, proactivePaused: Boolean(data.proactive_paused) }));
      setSystem((current) => ({ ...current, heartbeat: data.proactive_paused ? "Paused" : "Watching" }));
      setStatus(data.proactive_paused ? "Proactive systems paused" : "Proactive systems online");
      addLog({ type: "system", label: data.proactive_paused ? "All proactive behavior paused" : "Proactive behavior resumed" });
    } catch (error) {
      console.error("Varyn kill-switch error:", error);
      addLog({ type: "error", label: "Could not change proactive state" });
    }
  }, [addLog, heartbeatState.proactivePaused, requireOwner, sessionId]);

  const toggleFullscreen = useCallback(async () => {
    if (typeof document === "undefined") return;
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else if (stageRef.current?.requestFullscreen) {
        await stageRef.current.requestFullscreen();
      } else {
        throw new Error("Fullscreen is unavailable in this browser.");
      }
    } catch (error) {
      addLog({ type: "error", label: error.message || "Fullscreen unavailable" });
    }
  }, [addLog]);

  const dismissHeartbeatNotice = useCallback(async (noticeId) => {
    if (!requireOwner("Dismissing monitoring notices")) return;
    try {
      const response = await fetch("/api/varyn/heartbeat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "dismiss", noticeId }),
      });
      if (!response.ok) throw new Error("Notice dismissal failed.");
      setHeartbeatState((current) => ({
        ...current,
        notices: current.notices.filter((notice) => notice.id !== noticeId),
      }));
      addLog({ type: "system", label: "Heartbeat notice dismissed" });
    } catch {
      addLog({ type: "error", label: "Could not dismiss heartbeat notice" });
    }
  }, [addLog, requireOwner]);

  useEffect(() => pollDashboard("/api/varyn/config", {
    accept: (data) => Boolean(data.runtime && data.voice),
    onData(data) {
      stopPhrasesRef.current = data.voice?.stop_commands?.length ? data.voice.stop_commands : ["stop"];
      const configuredVoiceMode = data.voice?.input_mode === "open-mic" ? "open-mic" : "push-to-talk";
      const configuredPushKey = data.voice?.push_to_talk_key || "Space";
      const configuredParagraphPause = Number(data.voice?.paragraph_pause_ms);
      voiceModeRef.current = configuredVoiceMode;
      pushToTalkKeyRef.current = configuredPushKey;
      paragraphPauseRef.current = Number.isFinite(configuredParagraphPause) ? configuredParagraphPause : 170;
      setVoiceMode(configuredVoiceMode);
      setPushToTalkKey(configuredPushKey);
      setOpenMicAvailable(data.voice?.open_mic_enabled !== false);
      const backendPort = data.runtime?.backend_port;
      const backendHosted = data.runtime?.hosted;
      setHeartbeatState((current) => ({
        ...current,
        watchlist: data.watchlist?.length ? data.watchlist : current.watchlist,
      }));
      setSystem((current) => ({
        ...current,
        ...providerLabels(data.provider),
        backend: backendLabel({ hosted: backendHosted, backendPort }) || current.backend,
        voice: configuredVoiceMode === "open-mic" ? "Open mic standby" : "PTT ready",
      }));
      setStatus((current) => current === "Connecting" ? "Agent ready" : current);
      addLog({ type: "system", label: "Runtime configuration loaded" });
    },
    onUnavailable() {
      setSystem((current) => ({ ...current, provider: "Unavailable", providerVerified: false, model: "Unavailable", backend: "Disconnected" }));
      addLog({ type: "error", label: "Runtime configuration unavailable; retrying" });
    },
  }), [addLog]);

  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const silenceTimer = silenceTimerRef;
    const recognitionRestartTimer = recognitionRestartTimerRef;
    const voicePlayer = voicePlayerRef;
    setCurrentTime(formatTime());
    const clockTimer = window.setInterval(() => setCurrentTime(formatTime()), 1000);
    const onKeyDown = (event) => {
      if (event.key === "Escape") {
        setActiveAnalysis(null);
      }
    };
    const onFullscreenChange = () => setIsFullscreen(Boolean(document.fullscreenElement));
    window.addEventListener("keydown", onKeyDown);
    document.addEventListener("fullscreenchange", onFullscreenChange);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("fullscreenchange", onFullscreenChange);
      window.clearInterval(clockTimer);
      window.clearTimeout(silenceTimer.current);
      window.clearTimeout(recognitionRestartTimer.current);
      speechRunRef.current += 1;
      voicePlayer.current?.dispose();
      cloudPlayerRef.current?.dispose();
      nativePlayerRef.current?.cancel();
      listeningRef.current = false;
      recognitionRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (typeof document === "undefined") return undefined;
    const onVisibilityChange = () => {
      if (document.hidden) {
        window.clearTimeout(recognitionRestartTimerRef.current);
        return;
      }
      if (openMicVisibilityResumeRef.current && openMicEnabledRef.current) {
        openMicVisibilityResumeRef.current = false;
        openMicRestartCountRef.current = 0;
        restartRecognition("open-mic");
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [restartRecognition]);

  useEffect(() => {
    if (typeof window === "undefined") return undefined;

    const onPushToTalkDown = (event) => {
      if (event.code !== pushToTalkKeyRef.current || event.repeat || isTextEntryTarget(event.target)) return;
      event.preventDefault();
      beginPushToTalk();
    };
    const onPushToTalkUp = (event) => {
      if (event.code !== pushToTalkKeyRef.current || !pushToTalkHeldRef.current) return;
      event.preventDefault();
      releasePushToTalk();
    };
    const releaseOnBlur = () => {
      if (pushToTalkHeldRef.current) releasePushToTalk();
    };

    window.addEventListener("keydown", onPushToTalkDown);
    window.addEventListener("keyup", onPushToTalkUp);
    window.addEventListener("blur", releaseOnBlur);
    return () => {
      window.removeEventListener("keydown", onPushToTalkDown);
      window.removeEventListener("keyup", onPushToTalkUp);
      window.removeEventListener("blur", releaseOnBlur);
    };
  }, [beginPushToTalk, releasePushToTalk]);

  useEffect(() => pollDashboard("/api/varyn/telemetry", {
    interval: 1500,
    accept: (data) => data.source === "psutil",
    onData(data) {
      const networkKbps = Number(data.network_kbps);
      setTelemetry({
        cpu: Number(data.cpu_percent),
        mem: Number(data.memory_percent),
        net: networkKbps,
        netLevel: Math.min(100, Math.log10(Math.max(0, networkKbps) + 1) * 28),
        uptime: data.uptime || "N/A",
        proc: data.process_count ?? "N/A",
        os: data.os || "N/A",
        source: "psutil",
      });
    },
    onUnavailable() {
      setTelemetry((current) => ({
        ...current,
        cpu: "N/A",
        mem: "N/A",
        net: "N/A",
        netLevel: 0,
        proc: "N/A",
        uptime: "N/A",
        os: "N/A",
        source: "unavailable",
      }));
      addLog({ type: "error", label: "Live telemetry unavailable" });
    },
    onRestored: () => addLog({ type: "system", label: "Live telemetry restored" }),
  }), [addLog]);

  useEffect(() => pollDashboard("/api/varyn/heartbeat", {
    accept: (data) => typeof data.enabled === "boolean",
    interval: 5000,
    onData(data) {
      const notices = Array.isArray(data.notices) ? data.notices : [];
      setHeartbeatState((current) => {
        const watchlist = Array.isArray(data.watchlist) ? data.watchlist : current.watchlist;
        return {
          enabled: Boolean(data.enabled),
          running: Boolean(data.running),
          proactivePaused: Boolean(data.proactive_paused),
          notices,
          heldNoticeCount: Number(data.held_notice_count || 0),
          nextDue: data.next_due || null,
          watchlist,
          marketSnapshot: reconcileMarketSnapshot(current.marketSnapshot, data.market_snapshot, watchlist),
        };
      });
      setSourceHealth({
        overall: data.source_health?.overall || "unknown",
        sources: data.source_health?.sources || {},
        updatedAt: data.source_health?.updated_at || null,
      });
      setSystem((current) => ({
        ...current,
        heartbeat: data.proactive_paused
          ? "Paused"
          : data.enabled
            ? (data.running ? "Scanning" : "Watching")
            : "Disabled",
        data: data.source_health?.overall === "healthy"
          ? "Validated"
          : data.source_health?.overall === "degraded"
            ? "Degraded"
            : "Awaiting",
      }));

      notices.forEach((notice) => {
        if (seenNoticeIdsRef.current.has(notice.id)) return;
        seenNoticeIdsRef.current.add(notice.id);
        addLog({
          type: notice.severity === "critical" ? "error" : "risk",
          label: `Heartbeat: ${notice.title}`,
        });
      });
    },
    onUnavailable() {
      setSystem((current) => ({ ...current, heartbeat: "Unavailable", data: "Unavailable" }));
      setSourceHealth((current) => ({ ...current, overall: "unavailable", sources: Object.fromEntries(
        Object.entries(current.sources).map(([name, source]) => [name, { ...source, status: "stale" }]),
      ) }));
      setHeartbeatState((current) => ({ ...current, running: false, marketSnapshot: {
        ...current.marketSnapshot, symbols: current.marketSnapshot.symbols.map((item) => ({ ...item, stale: true })),
      } }));
      addLog({ type: "error", label: "Heartbeat unavailable" });
    },
    onRestored: () => addLog({ type: "system", label: "Heartbeat connection restored" }),
  }), [addLog]);

  useEffect(() => {
    const responseBox = responseBoxRef.current;
    if (responseBox) responseBox.scrollTop = responseBox.scrollHeight;
  }, [agentReply]);

  const submitCommand = (event) => {
    event.preventDefault();
    processCommand(command);
  };

  const marketTickerItems = useMemo(
    () => buildMarketTickerItems(heartbeatState.marketSnapshot.symbols, heartbeatState.watchlist),
    [heartbeatState.marketSnapshot.symbols, heartbeatState.watchlist],
  );
  const marketTimestamp = formatMarketTimestamp(
    heartbeatState.marketSnapshot.sampledAt || heartbeatState.marketSnapshot.indexUpdatedAt,
  );

  const selectedNativeVoice = resolveNativeVoice(nativeVoices, nativeChoice);

  return (
    <main className={`varyn-shell is-${state} ${isFullscreen ? "is-fullscreen" : ""}`}>
      <section ref={stageRef} className="live-stage" aria-label="Varyn live assistant interface">
        <div className="corner corner-tl" aria-hidden="true" />
        <div className="corner corner-tr" aria-hidden="true" />
        <div className="corner corner-bl" aria-hidden="true" />
        <div className="corner corner-br" aria-hidden="true" />

        <header className="top-command-bar">
          <span>VARYN</span>
          <strong>AI Risk Intelligence Command System</strong>
          <div className="top-status-actions">
            <time>{currentTime}</time>
            <button
              className="top-icon-button"
              onClick={toggleFullscreen}
              title={isFullscreen ? "Exit fullscreen" : "Enter fullscreen"}
              type="button"
              aria-label={isFullscreen ? "Exit fullscreen" : "Enter fullscreen"}
            >
              {isFullscreen ? <Minimize2 aria-hidden="true" size={16} /> : <Maximize2 aria-hidden="true" size={16} />}
            </button>
          </div>
        </header>

        <MarketTicker
          proactivePaused={heartbeatState.proactivePaused}
          running={heartbeatState.running}
          items={marketTickerItems}
          timestamp={marketTimestamp}
          sampledAt={heartbeatState.marketSnapshot.sampledAt}
        />

        <SystemPanel telemetry={telemetry} status={status} sourceHealth={sourceHealth} system={system} />

        <OrbitalField />

        <div className="vital-core">
          <div className="orbital-core-frame">
            <button
              className={`orbital-core ${pushToTalkHeld ? "is-held" : ""}`}
              onPointerDown={beginPushToTalk}
              onPointerUp={releasePushToTalk}
              onPointerCancel={releasePushToTalk}
              onPointerLeave={releasePushToTalk}
              type="button"
              aria-label={`Hold for Varyn push-to-talk. Keyboard key: ${pushToTalkKeyLabel(pushToTalkKey)}`}
            >
              <span className="orbit orbit-one" />
              <span className="orbit orbit-two" />
              <span className="orbit orbit-three" />
              <span className="orbit orbit-four" />
              <span className="orbit orbit-five" />
              <span className="scan-line" />
              <span className="scan-line scan-line-secondary" />
              <span className="crosshair crosshair-x" />
              <span className="crosshair crosshair-y" />
              <span className="pulse-ring pulse-one" />
              <span className="pulse-ring pulse-two" />
              <span className="core-glass">
                <strong>VARYN</strong>
              </span>
            </button>
            <div className="core-state-readout" aria-live="polite">
              {state}
            </div>
          </div>
          <div className="waveform" aria-hidden="true">
            {Array.from({ length: 36 }).map((_, index) => (
              <span key={index} style={{ "--i": index }} />
            ))}
          </div>
        </div>

        <aside className="system-panel right-panel" aria-label="Activity and response">
          <div className="panel-heading">Activity Log</div>
          <div className="activity-log">
            {heartbeatState.notices.map((notice) => (
              <details className={`heartbeat-readout notice-${notice.severity}`} key={notice.id}>
                <summary>
                  <span>{notice.symbol}</span>
                  <strong>{notice.title}</strong>
                </summary>
                <p>{notice.message}</p>
                <p>{notice.risk_read || "A configured heartbeat threshold was crossed."}</p>
                <div className="notice-meta">
                  <span>{notice.window || "market event"}</span>
                  <span>{notice.confidence || "Unrated"} confidence</span>
                  <span>{notice.source || "Heartbeat cache"}</span>
                </div>
                <div className="notice-actions">
                  <button
                    onClick={() => processCommand(notice.analysis_prompt || `Analyze ${notice.symbol} risk.`)}
                    type="button"
                  >
                    Run analysis
                  </button>
                  <button onClick={() => dismissHeartbeatNotice(notice.id)} type="button">
                    Dismiss
                  </button>
                </div>
              </details>
            ))}
            {activityLog.map((event, index) => (
              <div className={`log-line log-${event.type}`} key={`${event.label}-${index}`}>
                <span>{event.time || "--:--:--"}</span>
                <p>{event.label}</p>
              </div>
            ))}
          </div>
          <div className="transcript-box" aria-live="polite">
            <span>Heard</span>
            <p>{heardTranscript || "No voice transcript yet."}</p>
          </div>
          <div className="panel-heading response-heading">Varyn Response</div>
          <div ref={responseBoxRef} className={`response-box ${processing ? "is-pending" : ""}`}>
            {agentReply ? cleanDisplayText(agentReply) : "Awaiting command input."}
          </div>
          {memoArtifacts.length > 0 && (
            <div className="memo-downloads" aria-label="Risk memo downloads">
              <span>Download memo</span>
              <div>
                {memoArtifacts.map((artifact) => (
                  <button
                    key={`${artifact.format}-${artifact.filename}`}
                    onClick={() => {
                      try {
                        downloadMemoArtifact(artifact);
                        addLog({ type: "system", label: `${artifact.format.toUpperCase()} memo downloaded` });
                      } catch (error) {
                        setAgentReply(error.message || "The memo download could not be prepared.");
                        addLog({ type: "error", label: "Memo download failed" });
                      }
                    }}
                    type="button"
                  >
                    {artifact.format === "markdown" ? "MD" : artifact.format.toUpperCase()}
                  </button>
                ))}
              </div>
            </div>
          )}
          <button
            className={`file-zone ${selectedFile?.ready ? "file-ready" : ""}`}
            onClick={openFilePicker}
            onDragOver={(event) => event.preventDefault()}
            onDrop={handleFileDrop}
            type="button"
          >
            <span>{selectedFile ? selectedFile.name : "File Upload"}</span>
            <p>
              {selectedFile
                ? `${selectedFile.status}: ${selectedFile.message || selectedFile.size}`
                : "Click to load txt, md, csv, json, code, pdf, or image reference files."}
            </p>
            {selectedFile?.extractedChars > 0 && <small>{selectedFile.extractedChars} characters extracted</small>}
            {selectedFile?.securityStatus === "flagged" && <small className="file-security">Instruction-like content flagged as data</small>}
          </button>
          <input
            ref={fileInputRef}
            className="visually-hidden"
            type="file"
            accept=".txt,.md,.csv,.json,.js,.jsx,.ts,.tsx,.py,.html,.css,.pdf,image/*"
            onChange={handleFileSelected}
          />
        </aside>

        {pendingConfirmation && (
          <aside className="confirmation-panel" aria-live="assertive" aria-label="Action confirmation required">
            <div className="panel-label">Confirmation required</div>
            <h2>{pendingConfirmation.action.replaceAll("_", " ")}</h2>
            <p>{pendingConfirmation.what_it_will_do}</p>
            <small>Approval applies only to this exact action.</small>
            <div className="confirmation-actions">
              <button
                className="control-button danger"
                disabled={Boolean(resolvingDecision)}
                onClick={() => resolveConfirmation("deny")}
                type="button"
              >
                {resolvingDecision === "deny" ? "Denying…" : "Deny"}
              </button>
              <button
                className="control-button primary"
                disabled={Boolean(resolvingDecision)}
                onClick={() => resolveConfirmation("approve")}
                type="button"
              >
                {resolvingDecision === "approve" ? "Approving…" : "Approve once"}
              </button>
            </div>
          </aside>
        )}

        {ownerPromptOpen && (
          <aside className="owner-access-panel" aria-live="polite" aria-label="Owner access">
            <div className="panel-label">Protected controls</div>
            <h2>Owner access</h2>
            <p>Unlock uploads, memory, exports, confirmations, and monitoring controls.</p>
            {ownerAccessConfigured ? (
              <form onSubmit={submitOwnerAccess}>
                <label htmlFor="owner-access-key">Access key</label>
                <input
                  autoComplete="current-password"
                  id="owner-access-key"
                  onChange={(event) => setOwnerAccessKey(event.target.value)}
                  type="password"
                  value={ownerAccessKey}
                />
                {ownerAccessError && <small>{ownerAccessError}</small>}
                <div className="confirmation-actions">
                  <button className="control-button" onClick={() => setOwnerPromptOpen(false)} type="button">
                    Cancel
                  </button>
                  <button className="control-button primary" type="submit">Unlock</button>
                </div>
              </form>
            ) : (
              <>
                <p>Owner access is not configured on this deployment.</p>
                <button className="control-button" onClick={() => setOwnerPromptOpen(false)} type="button">Close</button>
              </>
            )}
          </aside>
        )}

        {activeAnalysis && <AnalysisPanel analysis={activeAnalysis} onDismiss={dismissAnalysis} />}

        <form className="command-deck" onSubmit={submitCommand}>
          <div className="command-deck-header">
            <label htmlFor="varyn-command">Command Input</label>
            {!ownerAuthenticated && (
              <span className="usage-limit-note">Public usage: 10 requests/hour</span>
            )}
          </div>
          <div className="command-row">
            <input
              autoComplete="off"
              id="varyn-command"
              onChange={(event) => setCommand(event.target.value)}
              placeholder="Ask Varyn anything, or request a structured risk assessment."
              value={command}
            />
            <button type="submit">Send</button>
          </div>
          <div className="deck-actions">
            <div className="voice-mode-toggle" role="group" aria-label="Voice input mode">
              <button
                className={voiceMode === "push-to-talk" ? "is-active" : ""}
                onClick={() => selectVoiceMode("push-to-talk")}
                type="button"
              >
                Push to talk
              </button>
              <button
                className={voiceMode === "open-mic" ? "is-active" : ""}
                disabled={!openMicAvailable}
                onClick={() => selectVoiceMode("open-mic")}
                type="button"
              >
                Open mic
              </button>
            </div>
            {voiceMode === "push-to-talk" ? (
              <button
                className={`control-button primary push-to-talk ${pushToTalkHeld ? "is-held" : ""}`}
                onPointerDown={beginPushToTalk}
                onPointerUp={releasePushToTalk}
                onPointerCancel={releasePushToTalk}
                onPointerLeave={releasePushToTalk}
                onKeyDown={(event) => {
                  if ((event.key === " " || event.key === "Enter") && !event.repeat) {
                    event.preventDefault();
                    beginPushToTalk();
                  }
                }}
                onKeyUp={(event) => {
                  if (event.key === " " || event.key === "Enter") {
                    event.preventDefault();
                    releasePushToTalk();
                  }
                }}
                title={`Hold ${pushToTalkKeyLabel(pushToTalkKey)} or hold this control to speak`}
                type="button"
              >
                {pushToTalkHeld || listening ? "Listening" : "Hold to talk"}
              </button>
            ) : (
              <button className="control-button primary" onClick={openMicEnabled ? stopVoice : startOpenMic} type="button">
                {openMicEnabled ? "Disable open mic" : "Enable open mic"}
              </button>
            )}
            <button className="control-button danger" onClick={() => {
              cancelSpeech();
              if (openMicEnabledRef.current) restartRecognition("open-mic");
            }} type="button">
              Stop speaking
            </button>
            <button
              className={`control-button kill-switch ${heartbeatState.proactivePaused ? "is-paused" : ""}`}
              onClick={toggleProactive}
              title="Pauses heartbeat and background monitoring while chat remains available"
              type="button"
            >
              {heartbeatState.proactivePaused ? "Resume Monitoring" : "Pause Monitoring"}
            </button>
            <details className="secondary-actions">
              <summary className="control-button" title="Session and analysis actions">
                <MoreHorizontal aria-hidden="true" size={16} />
                More
              </summary>
              <div className="secondary-actions-menu">
                {ownerAuthenticated ? (
                  <button className="control-button owner-control" onClick={logoutOwner} type="button">
                    Lock owner access
                  </button>
                ) : (
                  <button className="control-button owner-control" onClick={requestOwnerAccess} type="button">
                    Owner access
                  </button>
                )}
                <button className="control-button" disabled={!selectedFile} onClick={clearFileContext} type="button">
                  Clear file
                </button>
                <button className="control-button" onClick={resetSession} type="button">
                  Reset session
                </button>
                <button className="control-button" disabled={!activeAnalysis} onClick={dismissAnalysis} type="button">
                  Clear analysis
                </button>
              </div>
            </details>
          </div>
          <div className="voice-output">
            <div className="voice-field">
              <label htmlFor="varyn-voice-mode">Speech mode</label>
              <select id="varyn-voice-mode" disabled={!voicePreferencesReady} value={voiceModeOutput} onChange={(event) => changeOutputMode(event.target.value)}>
                <option value="fast">Fast Voice</option>
                <option value="neural">Neural Voice</option>
                {CLOUD_VOICE_ENABLED && <option value="cloud">Cloud Voice</option>}
                <option value="off">Off</option>
              </select>
            </div>
            {voiceModeOutput === "fast" && (
              <div className="voice-field">
                <label htmlFor="varyn-native-voice">American English voice</label>
                <select id="varyn-native-voice" value={nativeChoice || (selectedNativeVoice ? nativeVoiceKey(selectedNativeVoice) : "")} onChange={(event) => changeNativeVoice(event.target.value)}>
                  <option value="" disabled>Select a voice</option>
                  {nativeChoice && !selectedNativeVoice && <option value={nativeChoice} disabled>Saved voice unavailable</option>}
                  {nativeVoices.map((voice) => <option key={nativeVoiceKey(voice)} value={nativeVoiceKey(voice)}>{voice.name} · {voice.localService ? "On device" : "Remote"}</option>)}
                </select>
              </div>
            )}
            {voiceModeOutput === "neural" && (
              <div className="voice-field">
                <label htmlFor="varyn-voice-profile">Neural voice</label>
                <select id="varyn-voice-profile" value={voiceProfile} onChange={(event) => changeVoiceProfile(event.target.value)}>
                  {Object.entries(VOICE_PROFILES).map(([id, profile]) => <option key={id} value={id}>{profile.label}</option>)}
                </select>
              </div>
            )}
            {voiceModeOutput === "cloud" && CLOUD_VOICE_ENABLED && (
              <div className="voice-field">
                <label htmlFor="varyn-cloud-voice">Cloud voice</label>
                <select id="varyn-cloud-voice" value={cloudProfile} onChange={(event) => changeCloudProfile(event.target.value)}>
                  {Object.entries(CLOUD_VOICES).map(([id, profile]) => <option key={id} value={id}>{profile.label}</option>)}
                </select>
              </div>
            )}
            {voiceModeOutput !== "off" && (
              <button className="control-button" type="button" disabled={!voicePreferencesReady || voiceOutputBusy ||
                (voiceModeOutput === "fast" ? !selectedNativeVoice : voiceModeOutput === "cloud"
                  ? !ownerAuthenticated || !cloudPlaybackSupported : !voicePlaybackSupported)} onClick={previewVoice}>
                Preview voice
              </button>
            )}
            <span role="status" className="voice-output-status">
              {voiceOutputStatus || (voiceModeOutput === "off" ? "Speech output is off." : voiceModeOutput === "fast"
                ? nativeDiscovery === "unsupported" ? "Browser speech is unavailable. Text chat is available."
                  : selectedNativeVoice
                    ? selectedNativeVoice.localService ? "Speech runs on this device." : "Your browser sends spoken text to its speech service."
                    : nativeDiscovery === "searching" ? "Finding American English voices…" : nativeChoice ? "Saved voice unavailable. Choose another voice or use text chat." : nativeVoices.length ? "Select an American English voice to enable speech." : "No American English voices are available. Text chat is available."
                : voiceModeOutput === "cloud"
                  ? !ownerAuthenticated ? "Sign in to use Cloud Voice."
                    : !cloudPlaybackSupported ? "Cloud Voice is unavailable in this browser. Text chat is available."
                      : "Spoken text is sent to OpenRouter and Fish Audio."
                  : !voicePlaybackSupported ? "Neural speech is unavailable. Text chat is available."
                  : voiceReadiness && (voiceReadiness.profile === voiceProfile || !voiceReadiness.profile)
                    ? voiceReadiness.state === "Ready" ? "Voice ready" : voiceReadiness.state
                    : "Runs on this device. First use may download about 117 MB." )}
            </span>
          </div>
          {voiceError && <p className="voice-error" role="alert">{voiceError}</p>}
        </form>
      </section>
    </main>
  );
}
