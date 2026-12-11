import { manifestFields } from "../utils/operationalManifest";
import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  onSnapshot,
  serverTimestamp,
  setDoc, runTransaction, getDocsFromServer, increment,
} from "firebase/firestore";

import {
  getDownloadURL,
  ref as storageRef,
  uploadBytes,
} from "firebase/storage";

import { httpsCallable } from "firebase/functions";

import {
  db,
  functions,
  storage,
} from "../firebase";

import {
  logSystemIncident,
  logSystemSuccess,
  startSystemTimer,
} from "../utils/systemLogger.js";

function normalizeRole(role) {
  return String(role || "").trim().toLowerCase();
}

function cleanTag(tag) {
  return String(tag || "").replace(/\D+/g, "");
}

function normalizeStatus(s) {
  const v = String(s || "OPEN").trim().toUpperCase();

  return v === "OPEN" ||
    v === "RECEIVING" ||
    v === "LOADING" ||
    v === "LOADED"
    ? v
    : "OPEN";
}

function normalizeBagType(value) {
  const v = String(value || "CHECKED_BAG").trim().toUpperCase();

  return v === "CHECKED_BAG" ||
    v === "GATE_CHECK" ||
    v === "OVERSIZE"
    ? v
    : "CHECKED_BAG";
}

function getBagTypeLabel(value) {
  const v = normalizeBagType(value);

  if (v === "GATE_CHECK") return "Gate Check";
  if (v === "OVERSIZE") return "Oversize";

  return "Checked Bag";
}

function getErrorCode(error) {
  return error?.code || error?.name || null;
}

function getErrorMessage(error, fallback) {
  return error?.message || fallback || "Unknown error";
}

const MIN_TAG = 10;
const AUTO_SUBMIT_MS = 90;
const MOBILE_BREAKPOINT = 760;

export default function CounterScanPage({
  flightId,
  user,
  operationalContext,
}) {
  const role = useMemo(() => normalizeRole(user?.role), [user]);

  const canDeleteScans =
    role === "station_manager" ||
    role === "duty_manager" ||
    role === "supervisor" ||
    role === "gate_controller" ||
    role === "agent";

  const operationalActor = useMemo(
    () => ({
      userId: user?.id || null,
      username: user?.username || null,
      fullName:
        operationalContext?.employeeFullName ||
        user?.fullName ||
        user?.username ||
        null,
      role: user?.role || null,
      systemRole:
        operationalContext?.systemRole ||
        user?.role ||
        null,
      basePosition:
        operationalContext?.basePosition ||
        user?.position ||
        null,
      operationalPosition:
        operationalContext?.operationalPosition ||
        "COUNTER_SCAN",
      operationalPositionLabel:
        operationalContext?.operationalPositionLabel ||
        "Counter Scan",
      loginAt:
        operationalContext?.loginAt ||
        null,
    }),
    [user, operationalContext]
  );

  const inputRef = useRef(null);
  const bingoInputRef = useRef(null);
  const timerRef = useRef(null);
  const savingRef = useRef(false);

  const [isMobile, setIsMobile] = useState(
    typeof window !== "undefined" ? window.innerWidth < MOBILE_BREAKPOINT : false
  );

  const [flight, setFlight] = useState(null);
  const [loadingFlight, setLoadingFlight] = useState(true);

  const [tagInput, setTagInput] = useState("");

  const [bagType, setBagType] = useState(
    localStorage.getItem(`counterBagType_${flightId}`) || "CHECKED_BAG"
  );

  const selectedBagType = normalizeBagType(bagType);

  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");

  const [rows, setRows] = useState([]);
  const [loadingRows, setLoadingRows] = useState(true);

  const [bagroomRows, setBagroomRows] = useState([]);
  const [loadingBagroomRows, setLoadingBagroomRows] = useState(true);

  const [deletingCounterTag, setDeletingCounterTag] = useState("");
  const [deletingBagroomTag, setDeletingBagroomTag] = useState("");

  const [bingoFile, setBingoFile] = useState(null);
  const [bingoStoragePath, setBingoStoragePath] = useState("");
  const [bingoImageUrl, setBingoImageUrl] = useState("");
  const [bingoDetectedTags, setBingoDetectedTags] = useState([]);
  const [bingoAnalyzing, setBingoAnalyzing] = useState(false);
  const [closingCounter, setClosingCounter] = useState(false);
  const [reopeningCounter, setReopeningCounter] = useState(false);
  const [selectedBingoAdditions, setSelectedBingoAdditions] = useState([]);

  /* =========================
     SYSTEM MONITOR HELPERS
  ========================= */

  const logCounterIncident = async ({
    action,
    status = "ERROR",
    severity = "MEDIUM",
    errorType = null,
    errorCode = null,
    message = null,
    tag = null,
    durationMs = null,
    metadata = {},
  }) => {
    await logSystemIncident({
      module: "COUNTER",
      action,
      status,
      severity,
      errorType,
      errorCode,
      message,
      user,
      operationalContext,
      flightId,
      flightNumber: flight?.flightNumber || null,
      bagTag: tag || null,
      durationMs,
      currentView: "counter",
      metadata,
    });
  };

  const reviewFlight = useRef(null);
  useEffect(() => {
    reviewFlight.current = flightId;
    resetBingoReview();
    setBingoAnalyzing(false);
    return () => { reviewFlight.current = null; };
  }, [flightId]);
  useEffect(() => {
    const onResize = () => {
      setIsMobile(window.innerWidth < MOBILE_BREAKPOINT);
    };

    window.addEventListener("resize", onResize);

    return () => {
      window.removeEventListener("resize", onResize);
    };
  }, []);

  useEffect(() => {
    if (!flightId) {
      setFlight(null);
      setLoadingFlight(false);
      return;
    }

    setLoadingFlight(true);

    const ref = doc(db, "flights", flightId);

    const unsub = onSnapshot(
      ref,
      (snap) => {
        if (!snap.exists()) {
          setFlight(null);
          setLoadingFlight(false);
          return;
        }

        setFlight({
          id: snap.id,
          ...snap.data(),
        });

        setLoadingFlight(false);
      },
      (e) => {
        console.error("Counter flight snapshot error:", e);
        setFlight(null);
        setLoadingFlight(false);
      }
    );

    return () => unsub();
  }, [flightId]);

  useEffect(() => {
    if (!flightId) {
      setRows([]);
      setLoadingRows(false);
      return;
    }

    setLoadingRows(true);

    const ref = collection(db, "flights", flightId, "counterScans");

    const unsub = onSnapshot(
      ref,
      (snap) => {
        const list = snap.docs.map((d) => ({
          id: d.id,
          ...d.data(),
        }));

        list.sort((a, b) => {
          const ta = a.createdAt?.seconds || 0;
          const tb = b.createdAt?.seconds || 0;
          return tb - ta;
        });

        setRows(list);
        setLoadingRows(false);
      },
      (e) => {
        console.error("Counter scans snapshot error:", e);
        setRows([]);
        setLoadingRows(false);
      }
    );

    return () => unsub();
  }, [flightId]);

  useEffect(() => {
    if (!flightId) {
      setBagroomRows([]);
      setLoadingBagroomRows(false);
      return;
    }

    setLoadingBagroomRows(true);

    const ref = collection(db, "flights", flightId, "bagroomScans");

    const unsub = onSnapshot(
      ref,
      (snap) => {
        const list = snap.docs.map((d) => ({
          id: d.id,
          ...d.data(),
        }));

        list.sort((a, b) => {
          const ta = a.createdAt?.seconds || 0;
          const tb = b.createdAt?.seconds || 0;
          return tb - ta;
        });

        setBagroomRows(list);
        setLoadingBagroomRows(false);
      },
      (e) => {
        console.error("Counter page Bagroom snapshot error:", e);
        setBagroomRows([]);
        setLoadingBagroomRows(false);
      }
    );

    return () => unsub();
  }, [flightId]);

  useEffect(() => {
    if (inputRef.current) {
      inputRef.current.focus();
    }
  }, []);

  useEffect(() => {
    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
      }
    };
  }, []);

  const isFlightLoaded = normalizeStatus(flight?.status) === "LOADED";
  const isCounterClosed = flight?.counterReceivingClosed === true;

  const canReopenCounter =
    role === "station_manager" ||
    role === "duty_manager" ||
    role === "duty_managers" ||
    role === "supervisor";

  const bagroomTagSet = useMemo(() => {
    return new Set(
      bagroomRows
        .map((row) => cleanTag(row.tag || row.id))
        .filter(Boolean)
    );
  }, [bagroomRows]);

  const counterTagSet = useMemo(() => {
    return new Set(
      rows
        .map((row) => cleanTag(row.tag || row.id))
        .filter(Boolean)
    );
  }, [rows]);

  const bingoDetectedTagSet = useMemo(
    () => new Set(bingoDetectedTags),
    [bingoDetectedTags]
  );

  const bingoMatchedTags = useMemo(
    () =>
      bingoDetectedTags.filter((tag) =>
        counterTagSet.has(tag)
      ),
    [bingoDetectedTags, counterTagSet]
  );

  const bingoMissingFromCounter = useMemo(
    () =>
      bingoDetectedTags.filter(
        (tag) => !counterTagSet.has(tag)
      ),
    [bingoDetectedTags, counterTagSet]
  );

  const counterNotOnBingo = useMemo(
    () =>
      Array.from(counterTagSet).filter(
        (tag) => !bingoDetectedTagSet.has(tag)
      ),
    [counterTagSet, bingoDetectedTagSet]
  );

  const counterReceivedCount = useMemo(() => {
    return rows.filter((row) => {
      const tag = cleanTag(row.tag || row.id);
      return tag && bagroomTagSet.has(tag);
    }).length;
  }, [rows, bagroomTagSet]);

  const counterPendingCount = Math.max(
    0,
    rows.length - counterReceivedCount
  );

  const bagroomWithoutCounterCount = useMemo(() => {
    return bagroomRows.filter((row) => {
      const tag = cleanTag(row.tag || row.id);
      return tag && !counterTagSet.has(tag);
    }).length;
  }, [bagroomRows, counterTagSet]);

  const validateOtherFlight = async (tag) => {
    const tagRef = doc(db, "bagTags", tag);
    const snap = await getDoc(tagRef);

    if (!snap.exists()) {
      return { ok: true };
    }

    const existing = snap.data();

    const existingFlightId =
      existing?.currentFlightId ||
      existing?.flightId ||
      null;

    if (!existingFlightId || existingFlightId === flightId) {
      return { ok: true };
    }

    const registeredFlightRef = doc(
      db,
      "flights",
      existingFlightId
    );

    const registeredFlightSnap = await getDoc(
      registeredFlightRef
    );

    if (!registeredFlightSnap.exists()) {
      console.warn(
        "Stale bag tag flight reference detected:",
        {
          tag,
          oldFlightId: existingFlightId,
          oldFlightNumber:
            existing?.flightNumber ||
            existing?.currentFlightNumber ||
            null,
          oldFlightDate: existing?.flightDate || null,
          newFlightId: flightId,
          newFlightNumber: flight?.flightNumber || null,
          newFlightDate: flight?.flightDate || null,
        }
      );

      return {
        ok: true,
        stale: true,
        existing,
      };
    }

    const registeredFlight = {
      id: registeredFlightSnap.id,
      ...registeredFlightSnap.data(),
    };

    return {
      ok: false,
      message:
        `\u274C This bag tag belongs to another flight/date.\n\n` +
        `Current flight: ${flight?.flightNumber || flightId} ` +
        `(${flight?.flightDate || "-"})\n` +
        `Registered flight: ${
          registeredFlight?.flightNumber ||
          existing?.flightNumber ||
          existing?.currentFlightNumber ||
          existingFlightId
        } (${
          registeredFlight?.flightDate ||
          existing?.flightDate ||
          "-"
        })\n\n` +
        `Do NOT accept this bag for this flight.`,
      existing: {
        ...existing,
        flightId: existingFlightId,
        flightNumber:
          registeredFlight?.flightNumber ||
          existing?.flightNumber ||
          existing?.currentFlightNumber ||
          null,
        flightDate:
          registeredFlight?.flightDate ||
          existing?.flightDate ||
          null,
      },
    };
  };

  const saveTrackingEvent = async (tag) => {
    const eventRef = doc(
      db,
      "bagTags",
      tag,
      "events",
      `counter_${Date.now()}`
    );

    await setDoc(eventRef, {
      type: "COUNTER_SCAN",
      location: "counter",
      message:
        `Bag tag created / scanned at counter \u00B7 ` +
        getBagTypeLabel(selectedBagType),
      tag,
      bagType: selectedBagType,
      bagTypeLabel: getBagTypeLabel(selectedBagType),
      flightId,
      flightNumber: flight?.flightNumber || null,
      flightDate: flight?.flightDate || null,
      gate: flight?.gate || null,
      employeeFullName: operationalActor.fullName,
      operationalPosition: operationalActor.operationalPosition,
      operationalPositionLabel: operationalActor.operationalPositionLabel,
      createdAt: serverTimestamp(),
      createdBy: operationalActor,
    });
  };

  const saveCounterScan = async (tag) => {
    const ref = doc(db, "flights", flightId, "counterScans", tag);
    const existing = await getDoc(ref);

    if (existing.exists()) {
      const message =
        `Duplicate scan. Bag tag ${tag} was already scanned at Counter.`;

      setErr(message);
      setTagInput("");

      await logCounterIncident({
        action: "BAG_SCAN",
        status: "WARNING",
        severity: "LOW",
        errorType: "DUPLICATE_SCAN",
        message,
        tag,
        metadata: {
          bagType: selectedBagType,
          bagTypeLabel: getBagTypeLabel(selectedBagType),
        },
      });

      return false;
    }

    await runTransaction(db, async tx => {
      const parent = doc(db, "flights", flightId);
      const live = (await tx.get(parent)).data();
      if (!live || live.counterReceivingClosed || normalizeStatus(live.status) === "LOADED")
        throw new Error("Counter is locked.");
      if ((await tx.get(ref)).exists()) throw new Error("Duplicate Counter scan.");
      tx.update(parent, { counterScanRevision: increment(1) });
      tx.set(ref, {
      tag,
      location: "counter",
      bagType: selectedBagType,
      bagTypeLabel: getBagTypeLabel(selectedBagType),
      employeeFullName: operationalActor.fullName,
      operationalPosition: operationalActor.operationalPosition,
      operationalPositionLabel: operationalActor.operationalPositionLabel,
      createdAt: serverTimestamp(),
      scannedBy: operationalActor,
    });

      tx.set(
      doc(db, "bagTags", tag),
      {
        tag,
        flightId,
        currentFlightId: flightId,
        flightNumber: flight?.flightNumber || null,
        currentFlightNumber: flight?.flightNumber || null,
        flightDate: flight?.flightDate || null,
        gate: flight?.gate || null,
        bagType: selectedBagType,
        bagTypeLabel: getBagTypeLabel(selectedBagType),
        employeeFullName: operationalActor.fullName,
        operationalPosition: operationalActor.operationalPosition,
        operationalPositionLabel: operationalActor.operationalPositionLabel,
        firstSeenAt: serverTimestamp(),
        lastSeenAt: serverTimestamp(),
        lastSeenLocation: "counter",
        lastSeenBy: operationalActor,
      },
      { merge: true }
    );
    });
    await saveTrackingEvent(tag);

    return true;
  };

  const deleteCounterScan = async (row) => {
    const tag = cleanTag(row?.tag || row?.id);

    if (!tag) return;

    if (!canDeleteScans) {
      setErr("You do not have permission to delete Counter scans.");
      return;
    }

    if (isCounterClosed) return setErr("Reopen Counter before changing scans.");
    if (isFlightLoaded) {
      setErr("This flight is already LOADED. Counter scans are locked.");
      return;
    }

    const confirmed = window.confirm(
      `Delete Counter scan?\n\nBag Tag: ${tag}\n\nThis action cannot be undone.`
    );

    if (!confirmed) return;

    try {
      setDeletingCounterTag(tag);
      setErr("");
      setMsg("");

      await runTransaction(db, async tx => {
        const parent = doc(db, "flights", flightId);
        const live = (await tx.get(parent)).data();
        if (!live || live.counterReceivingClosed || normalizeStatus(live.status) === "LOADED")
          throw new Error("Counter is locked.");
        const downstream = await Promise.all(["gateBagScans","bagroomScans","aircraftScans"]
          .map(name => tx.get(doc(parent, name, tag))));
        tx.delete(doc(parent, "counterScans", tag));
        tx.update(parent, { counterScanRevision: increment(1) });
        if (!downstream.some(d => d.exists())) tx.delete(doc(db, "bagTags", tag));
      });

      setMsg(`Counter scan deleted \u2705 ${tag}`);
    } catch (e) {
      console.error("Delete Counter scan error:", e);
      setErr("Could not delete Counter scan. Check Firestore rules/connection.");
    } finally {
      setDeletingCounterTag("");
    }
  };

  const deleteBagroomScan = async (row) => {
    const tag = cleanTag(row?.tag || row?.id);

    if (!tag) return;

    if (!canDeleteScans) {
      setErr("You do not have permission to delete Bagroom scans.");
      return;
    }

    if (isFlightLoaded) {
      setErr("This flight is already LOADED. Bagroom scans are locked.");
      return;
    }

    const confirmed = window.confirm(
      `Delete Bagroom scan?\n\nBag Tag: ${tag}\n` +
        `Cart: ${row?.cartNumber || "-"}\n\n` +
        `This action cannot be undone.`
    );

    if (!confirmed) return;

    try {
      setDeletingBagroomTag(tag);
      setErr("");
      setMsg("");

      await deleteDoc(
        doc(db, "flights", flightId, "bagroomScans", tag)
      );

      const counterSnap = await getDoc(
        doc(db, "flights", flightId, "counterScans", tag)
      );

      const aircraftSnap = await getDoc(
        doc(db, "flights", flightId, "aircraftScans", tag)
      );

      if (!aircraftSnap.exists() && counterSnap.exists()) {
        const counterData = counterSnap.data();

        await setDoc(
          doc(db, "bagTags", tag),
          {
            tag,
            flightId,
            flightNumber: flight?.flightNumber || null,
            flightDate: flight?.flightDate || null,
            gate: flight?.gate || null,
            bagType: counterData?.bagType || "CHECKED_BAG",
            bagTypeLabel:
              counterData?.bagTypeLabel ||
              getBagTypeLabel(counterData?.bagType),
            lastSeenAt: counterData?.createdAt || serverTimestamp(),
            lastSeenLocation: "counter",
            lastSeenCart: null,
            lastSeenBy: counterData?.scannedBy || null,
          },
          { merge: true }
        );
      }

      if (!aircraftSnap.exists() && !counterSnap.exists()) {
        await deleteDoc(doc(db, "bagTags", tag));
      }

      setMsg(`Bagroom scan deleted \u2705 ${tag}`);
    } catch (e) {
      console.error("Delete Bagroom scan error:", e);
      setErr("Could not delete Bagroom scan. Check Firestore rules/connection.");
    } finally {
      setDeletingBagroomTag("");
    }
  };

  const handleScanSubmit = async (forcedValue) => {
    if (savingRef.current) return;

    setMsg("");
    setErr("");

    const timer = startSystemTimer();

    if (!flight) {
      const message = "Flight not loaded.";
      setErr(message);

      await logCounterIncident({
        action: "BAG_SCAN",
        status: "ERROR",
        severity: "HIGH",
        errorType: "FLIGHT_NOT_AVAILABLE",
        message,
        durationMs: timer.elapsed(),
      });

      return;
    }

    if (isFlightLoaded || isCounterClosed) {
      const message = isCounterClosed
        ? "Counter Bags Receiving is CLOSED. New Counter scans are locked."
        : "This flight is already LOADED. Counter scan is locked.";

      setErr(message);
      setTagInput("");

      await logCounterIncident({
        action: "BAG_SCAN",
        status: "WARNING",
        severity: "LOW",
        errorType: "FLIGHT_LOCKED",
        message,
        durationMs: timer.elapsed(),
      });

      return;
    }

    const tag = cleanTag(forcedValue ?? tagInput);

    if (!tag) return;

    if (tag.length !== MIN_TAG) {
      const message =
        "Invalid bag tag. Bag tag must have exactly 10 digits.";

      setErr(message);

      await logCounterIncident({
        action: "BAG_SCAN",
        status: "WARNING",
        severity: "LOW",
        errorType: "INVALID_TAG",
        message,
        tag,
        durationMs: timer.elapsed(),
        metadata: {
          receivedLength: tag.length,
          requiredLength: MIN_TAG,
        },
      });

      return;
    }

    try {
      savingRef.current = true;

      const check = await validateOtherFlight(tag);

      if (!check.ok) {
        setErr(check.message);
        setTagInput("");

        await logCounterIncident({
          action: "BAG_SCAN",
          status: "WARNING",
          severity: "HIGH",
          errorType: "WRONG_FLIGHT",
          message: check.message,
          tag,
          durationMs: timer.elapsed(),
          metadata: {
            registeredFlightId:
              check?.existing?.flightId ||
              check?.existing?.currentFlightId ||
              null,
            registeredFlightNumber:
              check?.existing?.flightNumber || null,
            registeredFlightDate:
              check?.existing?.flightDate || null,
          },
        });

        return;
      }

      const saved = await saveCounterScan(tag);

      if (!saved) return;

      const durationMs = timer.elapsed();

      setMsg(
        `Counter scan saved \u2705 ${tag} \u00B7 ${getBagTypeLabel(
          selectedBagType
        )}`
      );

      setTagInput("");

      await logSystemSuccess({
        module: "COUNTER",
        action: "BAG_SCAN",
        durationMs,
      });

      inputRef.current?.focus();
    } catch (error) {
      console.error("Counter scan error:", error);

      const message =
        "Could not save Counter scan. Check Firestore rules/connection.";

      setErr(message);
      setTagInput("");

      await logCounterIncident({
        action: "BAG_SCAN",
        status: "ERROR",
        severity: "HIGH",
        errorType: "FIRESTORE_WRITE",
        errorCode: getErrorCode(error),
        message: getErrorMessage(error, message),
        tag,
        durationMs: timer.elapsed(),
        metadata: {
          bagType: selectedBagType,
          bagTypeLabel: getBagTypeLabel(selectedBagType),
        },
      });
    } finally {
      savingRef.current = false;
      inputRef.current?.focus();
    }
  };


  const resetBingoReview = () => {
    setBingoFile(null);
    setBingoStoragePath("");
    setBingoImageUrl("");
    setBingoDetectedTags([]);
    setSelectedBingoAdditions([]);
    if (bingoInputRef.current) {
      bingoInputRef.current.value = "";
    }
  };

  const analyzeBingoPhoto = async (file) => {
    if (!file || !flightId) return;

    setErr("");
    setMsg("");
    setBingoAnalyzing(true);
    setBingoDetectedTags([]);
    setSelectedBingoAdditions([]);

    try {
      if (!String(file.type || "").startsWith("image/")) {
        throw new Error("Bingo Sheet must be uploaded as a photo/image.");
      }

      const safeName = String(file.name || "bingo-sheet.jpg")
        .replace(/[^A-Za-z0-9._-]/g, "_");

      const path =
        `flights/${flightId}/bingoSheets/${Date.now()}_${safeName}`;

      const imageRef = storageRef(storage, path);

      await uploadBytes(imageRef, file, {
        contentType: file.type || "image/jpeg",
        customMetadata: {
          flightId: String(flightId),
          uploadedBy: String(user?.username || ""),
          source: "COUNTER_CLOSE_BINGO",
        },
      });

      const imageUrl = await getDownloadURL(imageRef);

      const analyze = httpsCallable(
        functions,
        "analyzeBingoSheet"
      );

      const response = await analyze({
        flightId,
        storagePath: path,
        userRole: user?.role || null,
        username: user?.username || null,
        employeeFullName: operationalActor.fullName || null,
        operationalPosition:
          operationalActor.operationalPosition || null,
        operationalPositionLabel:
          operationalActor.operationalPositionLabel || null,
      });

      const tags = Array.from(
        new Set(
          (response?.data?.tags || [])
            .map((value) => cleanTag(value))
            .filter((value) => value.length === MIN_TAG)
        )
      );

      if (reviewFlight.current !== flightId) return;
      setBingoFile(file);
      setBingoStoragePath(path);
      setBingoImageUrl(imageUrl);
      setBingoDetectedTags(tags);

      setSelectedBingoAdditions([]);

      if (tags.length === 0) {
        setErr(
          "No 10-digit bag tags were detected. Retake the Bingo Sheet photo with better lighting and the sheet centered."
        );
        return;
      }

      setMsg(
        `Bingo Sheet analyzed: ${tags.length} tag(s) detected.`
      );
    } catch (error) {
      console.error("Bingo Sheet analysis error:", error);
      setErr(
        error?.message ||
          "Unable to analyze Bingo Sheet. Check the photo and try again."
      );
    } finally {
      setBingoAnalyzing(false);
    }
  };

  const toggleBingoAddition = (tag) => {
    setSelectedBingoAdditions((current) =>
      current.includes(tag)
        ? current.filter((item) => item !== tag)
        : [...current, tag]
    );
  };

  const additions = bingoMissingFromCounter.filter(tag => selectedBingoAdditions.includes(tag));
  const closeCounterReceiving = async () => {
    setErr("");
    setMsg("");

    if (!flight || isFlightLoaded) {
      setErr("This flight cannot be closed for Counter receiving.");
      return;
    }

    if (isCounterClosed) {
      setErr("Counter Bags Receiving is already closed.");
      return;
    }

    if (!bingoStoragePath || bingoDetectedTags.length === 0) {
      setErr(
        "Take or upload the Bingo Sheet photo and complete the match before closing Counter."
      );
      return;
    }

    const ok = window.confirm(
      `Close Flight Bags Receiving?\n\nCounter scans: ${rows.length}\nBingo detected: ${bingoDetectedTags.length}\nMatched: ${bingoMatchedTags.length}\nBingo additions selected: ${additions.length}\nCounter tags not seen on Bingo: ${counterNotOnBingo.length}\n\nCounter scanning will be locked after confirmation. Gate may still add Last Minute Tags.`
    );

    if (!ok) return;

    try {
      setClosingCounter(true);

      const selectedAdditionSet =
        new Set(additions);

      const operationalTags = Array.from(
        new Set([
          ...Array.from(counterTagSet),
          ...additions,
        ])
      );

      for (const tag of additions) {
        const crossFlight = await validateOtherFlight(tag);
        if (!crossFlight.ok) {
          throw new Error(
            `Bingo tag ${tag} belongs to another active flight and was not added. Review the Bingo Sheet before closing.`
          );
        }
      }

      const total = await runTransaction(db, async batch => {
        const parent = doc(db, "flights", flightId);
        const live = (await batch.get(parent)).data();
        if (!live || live.counterReceivingClosed || normalizeStatus(live.status) === "LOADED")
          throw new Error("Counter is already locked.");
        const [counter, gate, previous] = await Promise.all(
          ["counterScans", "gateBagScans", "allowedBagTags"]
            .map(name => getDocsFromServer(collection(parent, name)))
        );
        if (counter.size !== counterTagSet.size || counter.docs.some(d => !counterTagSet.has(d.id)))
          throw new Error("Counter scans changed. Check the match and confirm again.");
        const fields = manifestFields(operationalTags, gate.docs.map(d => d.id));
        const current = new Set(fields.operationalTags);
        const existing = new Set(previous.docs.map(d => d.id));
        for (const item of previous.docs) {
          if (!current.has(item.id)) batch.delete(item.ref);
        }
        for (const tag of fields.operationalTags) {
          if (!operationalTags.includes(tag)) {
            if (!existing.has(tag)) batch.set(doc(parent, "allowedBagTags", tag), {
              tag, source: "GATE_LAST_MINUTE", gateLastMinute: true, importedAt: serverTimestamp()
            });
            continue;
          }
          const isBingoAddition =
            selectedAdditionSet.has(tag);

          batch.set(
            doc(
              db,
              "flights",
              flightId,
              "allowedBagTags",
              tag
            ),
            {
              tag,
              source: isBingoAddition
                ? "BINGO_SHEET_VERIFICATION"
                : "COUNTER_CLOSED_MANIFEST",
              importedAt: serverTimestamp(),
              importedBy: operationalActor,
              counterCloseSnapshot: true,
              bingoVerified:
                bingoDetectedTagSet.has(tag),
            },
            { merge: true }
          );

          if (isBingoAddition) {
            batch.set(
              doc(
                db,
                "flights",
                flightId,
                "counterScans",
                tag
              ),
              {
                tag,
                location: "counter",
                bagType: "CHECKED_BAG",
                bagTypeLabel: "Checked Bag",
                source: "BINGO_SHEET_VERIFICATION",
                reconciledAtCounterClose: true,
                employeeFullName:
                  operationalActor.fullName,
                operationalPosition:
                  operationalActor.operationalPosition,
                operationalPositionLabel:
                  operationalActor.operationalPositionLabel,
                createdAt: serverTimestamp(),
                scannedBy: operationalActor,
              },
              { merge: true }
            );

            if (!fields.gateLastMinuteTags.includes(tag)) batch.set(
              doc(db, "bagTags", tag),
              {
                tag,
                flightId,
                currentFlightId: flightId,
                flightNumber:
                  flight?.flightNumber || null,
                currentFlightNumber:
                  flight?.flightNumber || null,
                flightDate:
                  flight?.flightDate || null,
                gate: flight?.gate || null,
                bagType: "CHECKED_BAG",
                bagTypeLabel: "Checked Bag",
                source: "BINGO_SHEET_VERIFICATION",
                reconciledAtCounterClose: true,
                firstSeenAt: serverTimestamp(),
                lastSeenAt: serverTimestamp(),
                lastSeenLocation: "counter",
                lastSeenBy: operationalActor,
              },
              { merge: true }
            );
          }
        }

        batch.set(
        doc(db, "flights", flightId),
        {
          counterReceivingClosed: true,
          counterReceivingClosedAt:
            serverTimestamp(),
          counterReceivingClosedBy:
            operationalActor,
          counterClosedCount:
            operationalTags.length,
          counterScanCountAtClose:
            rows.length,
          bingoSheetVerified: true,
          bingoSheetStoragePath:
            bingoStoragePath,
          bingoSheetImageUrl:
            bingoImageUrl || null,
          bingoDetectedCount:
            bingoDetectedTags.length,
          bingoMatchedCount:
            bingoMatchedTags.length,
          bingoAddedCount:
            additions.length,
          bingoCounterNotDetectedCount:
            counterNotOnBingo.length,
          bingoDetectedTags:
            bingoDetectedTags,
          bingoCounterNotDetectedTags:
            counterNotOnBingo,
          strictManifest: true,
          strictManifestUpdatedAt:
            serverTimestamp(),
          strictManifestUpdatedBy:
            operationalActor,
          manifestSource:
            "COUNTER_CLOSE_PLUS_BINGO",
          counterClosedTags: operationalTags,
          ...fields,
          updatedAt: serverTimestamp(),
          updatedBy: operationalActor,
        },
        { merge: true }
      );

        batch.set(
        doc(
          db,
          "flights",
          flightId,
          "reports",
          `counter_close_${Date.now()}`
        ),
        {
          type: "COUNTER_BAGS_RECEIVING_CLOSED",
          counterScanCount: rows.length,
          operationalManifestCount:
            fields.operationalExpectedBagCount,
          bingoDetectedCount:
            bingoDetectedTags.length,
          bingoMatchedCount:
            bingoMatchedTags.length,
          bingoAddedCount:
            additions.length,
          bingoCounterNotDetectedCount:
            counterNotOnBingo.length,
          bingoAddedTags:
            additions,
          bingoCounterNotDetectedTags:
            counterNotOnBingo,
          bingoSheetStoragePath:
            bingoStoragePath,
          bingoSheetImageUrl:
            bingoImageUrl || null,
          createdAt: serverTimestamp(),
          createdBy: operationalActor,
        }
      );

      for (const tag of additions) {
        batch.set(
          doc(
            db,
            "bagTags",
            tag,
            "events",
            `bingo_counter_close_${Date.now()}_${tag}`
          ),
          {
            type:
              "BINGO_SHEET_VERIFICATION_ADDED",
            location: "counter",
            message:
              "Bag tag added during Counter close after Bingo Sheet verification.",
            tag,
            flightId,
            flightNumber:
              flight?.flightNumber || null,
            flightDate:
              flight?.flightDate || null,
            createdAt: serverTimestamp(),
            createdBy: operationalActor,
          }
        );
      }
        return fields.operationalExpectedBagCount;
      });
      setMsg(
        `Counter closed. Operational expected total including Gate: ${total}.`
      );
    } catch (error) {
      console.error(
        "Close Counter Bags Receiving error:",
        error
      );
      setErr(
        error?.message ||
          "Unable to close Counter Bags Receiving."
      );
    } finally {
      setClosingCounter(false);
    }
  };

  const reopenCounterReceiving = async () => {
    setErr("");
    setMsg("");

    if (!canReopenCounter) {
      setErr(
        "Only Supervisor, Duty Manager or Station Manager can reopen Counter receiving."
      );
      return;
    }

    const reason = window.prompt(
      "Reason for reopening Counter Bags Receiving:"
    );

    if (!String(reason || "").trim()) {
      return;
    }

    try {
      setReopeningCounter(true);

      await runTransaction(db, async tx => {
        const ref = doc(db, "flights", flightId);
        const current = (await tx.get(ref)).data();
        if (!current?.counterReceivingClosed || current.aircraftLoadingCompleted ||
            normalizeStatus(current.status) === "LOADED") throw new Error("Cannot reopen this flight.");
        tx.update(ref, {
          counterReceivingClosed: false,
          counterClosedTags: null,
          strictManifest: false,
          operationalExpectedBagCount: null,
          operationalTags: null,
          counterReceivingReopenedAt:
            serverTimestamp(),
          counterReceivingReopenedBy:
            operationalActor,
          counterReceivingReopenReason:
            String(reason).trim(),
          updatedAt: serverTimestamp(),
          updatedBy: operationalActor,
        });
        tx.set(
        doc(
          db,
          "flights",
          flightId,
          "reports",
          `counter_reopen_${Date.now()}`
        ),
        {
          type:
            "COUNTER_BAGS_RECEIVING_REOPENED",
          reason: String(reason).trim(),
          createdAt: serverTimestamp(),
          createdBy: operationalActor,
        }
      );
      });

      resetBingoReview();
      setMsg("Counter Bags Receiving reopened.");
    } catch (error) {
      console.error(
        "Reopen Counter receiving error:",
        error
      );
      setErr(
        error?.message ||
          "Unable to reopen Counter receiving."
      );
    } finally {
      setReopeningCounter(false);
    }
  };

  const scheduleAutoSubmit = (value) => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
    }

    const cleaned = cleanTag(value);

    timerRef.current = setTimeout(() => {
      if (cleaned.length === MIN_TAG) {
        handleScanSubmit(cleaned);
      }
    }, AUTO_SUBMIT_MS);
  };

  const handleChange = (e) => {
    const value = e.target.value;

    setTagInput(value);

    if (!isFlightLoaded && !isCounterClosed) {
      scheduleAutoSubmit(value);
    }
  };

  const handleKeyDown = (e) => {
    if (e.key === "Enter" || e.key === "Tab") {
      e.preventDefault();
      handleScanSubmit();
    }
  };

  return (
    <div
      style={{
        background: "white",
        border: "1px solid #e5e7eb",
        borderRadius: isMobile ? 14 : 12,
        padding: isMobile ? 10 : 16,
      }}
    >
      <div
        style={{
          display: "flex",
          flexDirection: isMobile ? "column" : "row",
          justifyContent: "space-between",
          gap: isMobile ? 8 : 12,
          flexWrap: "wrap",
        }}
      >
        <div>
          <h2
            style={{
              margin: 0,
              fontSize: isMobile ? "1.3rem" : "1.5rem",
            }}
          >
            Counter Scan
          </h2>

          <p
            style={{
              marginTop: 5,
              marginBottom: 0,
              color: "#6b7280",
              fontSize: isMobile ? "0.82rem" : "0.9rem",
            }}
          >
            Scan or enter bag tags created at the ticket counter.
          </p>

          <div
            style={{
              marginTop: 7,
              display: "inline-flex",
              alignItems: "center",
              gap: 5,
              padding: "5px 8px",
              borderRadius: 999,
              background: "#eff6ff",
              border: "1px solid #bfdbfe",
              color: "#1d4ed8",
              fontWeight: 900,
              fontSize: "0.72rem",
            }}
          >
            Working as: {operationalActor.operationalPositionLabel}
          </div>

          {isFlightLoaded && (
            <div
              style={{
                marginTop: 8,
                display: "inline-flex",
                alignItems: "center",
                padding: "6px 9px",
                borderRadius: 999,
                background: "#dcfce7",
                border: "1px solid #86efac",
                color: "#166534",
                fontWeight: 900,
                fontSize: "0.78rem",
              }}
            >
              {"\u2705 Flight Loaded \u00B7 Counter locked"}
            </div>
          )}

          {isCounterClosed && !isFlightLoaded && (
            <div
              style={{
                marginTop: 8,
                display: "inline-flex",
                alignItems: "center",
                padding: "6px 9px",
                borderRadius: 999,
                background: "#fef3c7",
                border: "1px solid #f59e0b",
                color: "#92400e",
                fontWeight: 900,
                fontSize: "0.78rem",
              }}
            >
              Counter Bags Receiving CLOSED
            </div>
          )}
        </div>

        <div
          style={{
            textAlign: isMobile ? "left" : "right",
            fontSize: "0.82rem",
            display: "flex",
            gap: 10,
            flexWrap: "wrap",
            color: "#475569",
          }}
        >
          <span>
            Flight:{" "}
            <strong style={{ color: "#0f172a" }}>
              {loadingFlight ? "\u2026" : flight?.flightNumber || flightId}
            </strong>
          </span>

          <span>
            Date:{" "}
            <strong style={{ color: "#0f172a" }}>
              {loadingFlight ? "\u2026" : flight?.flightDate || "-"}
            </strong>
          </span>

          <span>
            Gate:{" "}
            <strong style={{ color: "#0f172a" }}>
              {loadingFlight ? "\u2026" : flight?.gate || "-"}
            </strong>
          </span>
        </div>
      </div>

      <hr
        style={{
          border: "none",
          borderTop: "1px solid #e5e7eb",
          margin: isMobile ? "10px 0" : "14px 0",
        }}
      />
      {flight && !isFlightLoaded && (
        <details key={flightId} style={{background:"#f0f7ff",padding:14,borderRadius:12,marginBottom:14}}>
          <summary style={{cursor:"pointer",fontWeight:800,color:"#123863"}}>
            {isCounterClosed ? "Counter closed · " + flight.operationalExpectedBagCount + " expected" : "Close Flight Bags Receiving · Bingo Sheet"}
          </summary>
          {isCounterClosed ? (
            <div>
              <p>Counter {flight.counterClosedCount} · Bingo additions {flight.bingoAddedCount} · Gate scans {flight.gateLastMinuteCount ?? 0}</p>
              {canReopenCounter && <button disabled={reopeningCounter} onClick={reopenCounterReceiving}>Reopen Counter</button>}
            </div>
          ) : (
            <fieldset disabled={closingCounter || bingoAnalyzing || loadingRows} style={{border:0,padding:0,minWidth:0}}>
              <p>Take or select a clear photo of the complete Bingo Sheet for this flight.</p>
              <input aria-label="Bingo Sheet photo" style={{maxWidth:"100%"}} ref={bingoInputRef} type="file" accept="image/*"
                onChange={e => analyzeBingoPhoto(e.target.files?.[0])}/>
              {bingoAnalyzing && <p role="status">Reading bag tags…</p>}
              {bingoFile && <button onClick={resetBingoReview}>Retake</button>}
              {bingoDetectedTags.length > 0 && <>
                <p>Counter {rows.length} · Detected {bingoDetectedTags.length} · Matched {bingoMatchedTags.length}</p>
                <p>Keep all Counter scans. Tags not detected in photo ({counterNotOnBingo.length})</p>
                <div style={{overflowWrap:"anywhere"}}>{counterNotOnBingo.join(" · ") || "None"}</div>
                <p>Check each additional tag against the sheet. Select only verified additions ({additions.length} of {bingoMissingFromCounter.length}).</p>
                <div style={{maxHeight:230,overflowY:"auto"}}>
                  {bingoMissingFromCounter.map(tag => <label key={tag} style={{display:"block",padding:10}}>
                    <input type="checkbox" checked={additions.includes(tag)} onChange={() => toggleBingoAddition(tag)}/> {tag}
                  </label>)}
                </div>
                <button style={{marginTop:12,padding:12,border:0,borderRadius:8,background:"#154672",color:"white",fontWeight:700}}
                  onClick={closeCounterReceiving}>{closingCounter ? "Closing…" : "Close Flight Bags Receiving"}</button>
              </>}
            </fieldset>
          )}
        </details>
      )}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: isMobile
            ? "1fr"
            : "minmax(320px, 0.9fr) minmax(0, 1.4fr)",
          gap: isMobile ? 10 : 12,
          alignItems: "start",
        }}
      >
        <section
          style={{
            border: "1px solid #e5e7eb",
            borderRadius: 12,
            padding: isMobile ? 10 : 12,
            background: "#f9fafb",
            position: isMobile ? "sticky" : "static",
            top: isMobile ? 0 : "auto",
            zIndex: isMobile ? 3 : "auto",
            boxShadow: isMobile ? "0 8px 18px rgba(15,23,42,0.06)" : "none",
          }}
        >
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: 8,
              marginBottom: 10,
            }}
          >
            <h3
              style={{
                margin: 0,
                fontSize: isMobile ? "1rem" : "1.08rem",
              }}
            >
              Scan Bag Tag
            </h3>

            <span
              style={{
                padding: "4px 8px",
                borderRadius: 999,
                background: "#eff6ff",
                color: "#1d4ed8",
                border: "1px solid #bfdbfe",
                fontWeight: 900,
                fontSize: "0.72rem",
              }}
            >
              {getBagTypeLabel(selectedBagType)}
            </span>
          </div>

          <label
            style={{
              display: "block",
              fontSize: "0.78rem",
              color: "#374151",
              marginBottom: 5,
              fontWeight: 800,
            }}
          >
            Bag Type
          </label>

          <select
            value={selectedBagType}
            onChange={(e) => {
              const next = normalizeBagType(e.target.value);

              setBagType(next);

              localStorage.setItem(
                `counterBagType_${flightId}`,
                next
              );

              if (inputRef.current) {
                inputRef.current.focus();
              }
            }}
            disabled={isFlightLoaded || isCounterClosed}
            style={{
              width: "100%",
              minHeight: isMobile ? 52 : 46,
              padding: "10px 12px",
              borderRadius: 12,
              border: "1px solid #cbd5e1",
              background:
                  isFlightLoaded || isCounterClosed
                    ? "#f3f4f6"
                    : "white",
              fontWeight: 900,
              fontSize: isMobile ? "1rem" : "0.9rem",
              marginBottom: 10,
            }}
          >
            <option value="CHECKED_BAG">Checked Bag</option>
            <option value="GATE_CHECK">Gate Check</option>
            <option value="OVERSIZE">Oversize</option>
          </select>

          <label
            style={{
              display: "block",
              fontSize: "0.78rem",
              color: "#374151",
              marginBottom: 5,
              fontWeight: 800,
            }}
          >
            Bag Tag Number
          </label>

          <input
            ref={inputRef}
            value={tagInput}
            onChange={handleChange}
            onKeyDown={handleKeyDown}
            inputMode="numeric"
            autoComplete="off"
            disabled={isFlightLoaded || isCounterClosed}
            placeholder={
              isFlightLoaded
                ? "Flight loaded / locked"
                : "Scan bag tag\u2026"
            }
            style={{
              width: "100%",
              minHeight: isMobile ? 58 : 48,
              padding: "10px 12px",
              borderRadius: 12,
              border: "2px solid #60a5fa",
              background: isFlightLoaded ? "#f3f4f6" : "white",
              fontFamily:
                "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
              fontSize: isMobile ? "1.08rem" : "0.95rem",
              boxSizing: "border-box",
              outline: "none",
            }}
          />

          <button
            onClick={() => handleScanSubmit()}
            disabled={isFlightLoaded || isCounterClosed}
            style={{
              width: "100%",
              minHeight: isMobile ? 54 : 46,
              marginTop: 9,
              padding: "10px 12px",
              borderRadius: 12,
              border: "1px solid #2563eb",
              background:
                isFlightLoaded || isCounterClosed
                  ? "#93c5fd"
                  : "#2563eb",
              color: "white",
              fontWeight: 900,
              fontSize: isMobile ? "0.98rem" : "0.9rem",
              cursor:
                isFlightLoaded || isCounterClosed
                  ? "not-allowed"
                  : "pointer",
            }}
          >
            Add Counter Scan
          </button>

          <p
            style={{
              marginTop: 8,
              marginBottom: 0,
              color: "#6b7280",
              fontSize: "0.74rem",
              lineHeight: 1.4,
            }}
          >
            Scanner saves automatically after reading the 10-digit bag tag.
          </p>

          {msg && (
            <div
              style={{
                marginTop: 8,
                padding: "8px 10px",
                borderRadius: 10,
                background: "#f0fdf4",
                border: "1px solid #bbf7d0",
                color: "#166534",
                fontWeight: 900,
                fontSize: "0.8rem",
              }}
            >
              {msg}
            </div>
          )}

          {err && (
            <div
              style={{
                marginTop: 8,
                padding: "8px 10px",
                borderRadius: 10,
                background: "#fef2f2",
                border: "1px solid #fecaca",
                color: "#b91c1c",
                fontWeight: 900,
                fontSize: "0.8rem",
                whiteSpace: "pre-wrap",
              }}
            >
              {err}
            </div>
          )}
        </section>

        <section
          style={{
            border: "1px solid #e5e7eb",
            borderRadius: 12,
            padding: isMobile ? 10 : 12,
          }}
        >
          <h3 style={{ marginTop: 0, marginBottom: 8 }}>
            {"Counter \u2192 Bagroom Match"}
          </h3>

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
              gap: 7,
              marginTop: 8,
            }}
          >
            <SummaryBox
              label="Counter"
              value={loadingRows ? "\u2026" : rows.length}
              background="#eff6ff"
              color="#1d4ed8"
              compact={isMobile}
            />

            <SummaryBox
              label="Received"
              value={
                loadingRows || loadingBagroomRows
                  ? "\u2026"
                  : counterReceivedCount
              }
              background="#dcfce7"
              color="#166534"
              compact={isMobile}
            />

            <SummaryBox
              label="Pending"
              value={
                loadingRows || loadingBagroomRows
                  ? "\u2026"
                  : counterPendingCount
              }
              background={
                counterPendingCount === 0
                  ? "#dcfce7"
                  : "#fee2e2"
              }
              color={
                counterPendingCount === 0
                  ? "#166534"
                  : "#991b1b"
              }
              compact={isMobile}
            />
          </div>

          <p
            style={{
              color: "#6b7280",
              fontSize: "0.75rem",
              marginTop: 8,
              marginBottom: 8,
            }}
          >
            {"Green = received in Bagroom \u00B7 Red = still pending"}
          </p>

          {loadingRows || loadingBagroomRows ? (
            <p style={{ color: "#6b7280" }}>
              {"Loading Counter and Bagroom scans\u2026"}
            </p>
          ) : rows.length === 0 ? (
            <p style={{ color: "#6b7280" }}>
              No Counter scans yet.
            </p>
          ) : isMobile ? (
            <div
              style={{
                display: "grid",
                gap: 8,
                maxHeight: 440,
                overflow: "auto",
              }}
            >
              {rows.map((row) => {
                const tag = cleanTag(row.tag || row.id);
                const received = bagroomTagSet.has(tag);
                const busy = deletingCounterTag === tag;

                return (
                  <div
                    key={row.id}
                    style={{
                      border: `1px solid ${
                        received ? "#86efac" : "#fca5a5"
                      }`,
                      borderLeft: `6px solid ${
                        received ? "#22c55e" : "#ef4444"
                      }`,
                      borderRadius: 12,
                      padding: 10,
                      background: received ? "#f0fdf4" : "#fef2f2",
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "start",
                        gap: 8,
                      }}
                    >
                      <div>
                        <div
                          style={{
                            fontFamily:
                              "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
                            fontSize: "0.98rem",
                            fontWeight: 900,
                            color: received ? "#166534" : "#991b1b",
                          }}
                        >
                          {tag}
                        </div>

                        <div
                          style={{
                            marginTop: 4,
                            color: "#475569",
                            fontSize: "0.76rem",
                          }}
                        >
                          {row.bagTypeLabel ||
                            getBagTypeLabel(row.bagType)}
                          {" \u00B7 "}
                          {row.scannedBy?.fullName ||
                            row.scannedBy?.username ||
                            "-"}
                          {row.scannedBy?.operationalPositionLabel
                            ? ` - ${row.scannedBy.operationalPositionLabel}`
                            : ""}
                        </div>
                      </div>

                      <span
                        style={{
                          display: "inline-flex",
                          padding: "4px 8px",
                          borderRadius: 999,
                          background: received ? "#dcfce7" : "#fee2e2",
                          color: received ? "#166534" : "#991b1b",
                          border: `1px solid ${
                            received ? "#86efac" : "#fca5a5"
                          }`,
                          fontSize: "0.7rem",
                          fontWeight: 900,
                        }}
                      >
                        {received ? "RECEIVED" : "PENDING"}
                      </span>
                    </div>

                {canDeleteScans && !isCounterClosed && (
                      <button
                        onClick={() => deleteCounterScan(row)}
                        disabled={busy || isFlightLoaded}
                        style={{
                          width: "100%",
                          minHeight: 40,
                          marginTop: 9,
                          borderRadius: 10,
                          border: "1px solid #ef4444",
                          background:
                            busy || isFlightLoaded ? "#fca5a5" : "#ef4444",
                          color: "white",
                          fontWeight: 900,
                          cursor:
                            busy || isFlightLoaded
                              ? "not-allowed"
                              : "pointer",
                        }}
                      >
                        {busy ? "Deleting\u2026" : "Delete Counter Scan"}
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <div
              style={{
                maxHeight: 360,
                overflow: "auto",
                marginTop: 8,
              }}
            >
              <table
                style={{
                  width: "100%",
                  borderCollapse: "collapse",
                }}
              >
                <thead>
                  <tr style={{ background: "#f9fafb" }}>
                    <th style={th}>Bag Tag</th>
                    <th style={th}>Type</th>
                    <th style={th}>Status</th>
                    <th style={th}>User</th>
                    <th style={{ ...th, textAlign: "right" }}>
                      Action
                    </th>
                  </tr>
                </thead>

                <tbody>
                  {rows.map((row) => {
                    const tag = cleanTag(row.tag || row.id);
                    const received = bagroomTagSet.has(tag);
                    const busy = deletingCounterTag === tag;

                    return (
                      <tr
                        key={row.id}
                        style={{
                          background: received ? "#f0fdf4" : "#fef2f2",
                        }}
                      >
                        <td style={td}>
                          <strong
                            style={{
                              color: received ? "#166534" : "#991b1b",
                            }}
                          >
                            {tag}
                          </strong>
                        </td>

                        <td style={td}>
                          {row.bagTypeLabel ||
                            getBagTypeLabel(row.bagType)}
                        </td>

                        <td style={td}>
                          <span
                            style={{
                              display: "inline-flex",
                              padding: "4px 8px",
                              borderRadius: 999,
                              background: received ? "#dcfce7" : "#fee2e2",
                              color: received ? "#166534" : "#991b1b",
                              border: `1px solid ${
                                received ? "#86efac" : "#fca5a5"
                              }`,
                              fontSize: "0.75rem",
                              fontWeight: 900,
                            }}
                          >
                            {received ? "RECEIVED" : "PENDING"}
                          </span>
                        </td>

                        <td style={{ ...td, color: "#6b7280" }}>
                          {row.scannedBy?.fullName ||
                            row.scannedBy?.username ||
                            "-"}
                          {row.scannedBy?.operationalPositionLabel
                            ? ` - ${row.scannedBy.operationalPositionLabel}`
                            : ""}
                        </td>

                        <td style={{ ...td, textAlign: "right" }}>
                {canDeleteScans && !isCounterClosed && (
                            <button
                              onClick={() => deleteCounterScan(row)}
                              disabled={busy || isFlightLoaded}
                              style={deleteButtonStyle(busy || isFlightLoaded)}
                            >
                              {busy ? "Deleting\u2026" : "Delete"}
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          <hr
            style={{
              border: "none",
              borderTop: "1px solid #e5e7eb",
              margin: "14px 0",
            }}
          />

          <h3 style={{ margin: 0 }}>
            Bagroom Received
          </h3>

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
              gap: 7,
              marginTop: 9,
            }}
          >
            <SummaryBox
              label="Bagroom Total"
              value={
                loadingBagroomRows
                  ? "\u2026"
                  : bagroomRows.length
              }
              background="#dcfce7"
              color="#166534"
              compact={isMobile}
            />

            <SummaryBox
              label="Without Counter"
              value={
                loadingRows || loadingBagroomRows
                  ? "\u2026"
                  : bagroomWithoutCounterCount
              }
              background={
                bagroomWithoutCounterCount === 0
                  ? "#f9fafb"
                  : "#ffedd5"
              }
              color={
                bagroomWithoutCounterCount === 0
                  ? "#374151"
                  : "#9a3412"
              }
              compact={isMobile}
            />
          </div>

          <p
            style={{
              color: "#6b7280",
              fontSize: "0.75rem",
              marginTop: 8,
              marginBottom: 8,
            }}
          >
            Orange = received in Bagroom without a matching Counter scan.
          </p>

          {loadingBagroomRows ? (
            <p style={{ color: "#6b7280" }}>
              {"Loading Bagroom scans\u2026"}
            </p>
          ) : bagroomRows.length === 0 ? (
            <p style={{ color: "#6b7280" }}>
              No bags received yet.
            </p>
          ) : isMobile ? (
            <div
              style={{
                display: "grid",
                gap: 8,
                maxHeight: 340,
                overflow: "auto",
              }}
            >
              {bagroomRows.map((row) => {
                const tag = cleanTag(row.tag || row.id);
                const existsAtCounter = counterTagSet.has(tag);
                const busy = deletingBagroomTag === tag;

                return (
                  <div
                    key={row.id}
                    style={{
                      border: `1px solid ${
                        existsAtCounter ? "#86efac" : "#fdba74"
                      }`,
                      borderLeft: `6px solid ${
                        existsAtCounter ? "#22c55e" : "#f97316"
                      }`,
                      borderRadius: 12,
                      padding: 10,
                      background: existsAtCounter ? "#f0fdf4" : "#fff7ed",
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "start",
                        gap: 8,
                      }}
                    >
                      <div>
                        <div
                          style={{
                            fontFamily:
                              "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
                            fontSize: "0.96rem",
                            fontWeight: 900,
                            color: "#0f172a",
                          }}
                        >
                          {tag}
                        </div>

                        <div
                          style={{
                            marginTop: 4,
                            color: "#475569",
                            fontSize: "0.75rem",
                          }}
                        >
                          Cart {row.cartNumber || "-"}
                          {" \u00B7 "}
                          {row.scannedBy?.fullName ||
                            row.scannedBy?.username ||
                            "-"}
                          {row.scannedBy?.operationalPositionLabel
                            ? ` - ${row.scannedBy.operationalPositionLabel}`
                            : ""}
                        </div>
                      </div>

                      <span
                        style={{
                          display: "inline-flex",
                          padding: "4px 8px",
                          borderRadius: 999,
                          background:
                            existsAtCounter ? "#dcfce7" : "#ffedd5",
                          color:
                            existsAtCounter ? "#166534" : "#9a3412",
                          border: `1px solid ${
                            existsAtCounter ? "#86efac" : "#fdba74"
                          }`,
                          fontSize: "0.68rem",
                          fontWeight: 900,
                        }}
                      >
                        {existsAtCounter ? "MATCHED" : "NO COUNTER"}
                      </span>
                    </div>

                    {canDeleteScans && (
                      <button
                        onClick={() => deleteBagroomScan(row)}
                        disabled={busy || isFlightLoaded}
                        style={{
                          width: "100%",
                          minHeight: 40,
                          marginTop: 9,
                          borderRadius: 10,
                          border: "1px solid #ef4444",
                          background:
                            busy || isFlightLoaded ? "#fca5a5" : "#ef4444",
                          color: "white",
                          fontWeight: 900,
                          cursor:
                            busy || isFlightLoaded
                              ? "not-allowed"
                              : "pointer",
                        }}
                      >
                        {busy ? "Deleting\u2026" : "Delete Bagroom Scan"}
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <div
              style={{
                maxHeight: 280,
                overflow: "auto",
                marginTop: 8,
              }}
            >
              <table
                style={{
                  width: "100%",
                  borderCollapse: "collapse",
                }}
              >
                <thead>
                  <tr style={{ background: "#f9fafb" }}>
                    <th style={th}>Bag Tag</th>
                    <th style={th}>Cart</th>
                    <th style={th}>Match</th>
                    <th style={th}>User</th>
                    <th style={{ ...th, textAlign: "right" }}>
                      Action
                    </th>
                  </tr>
                </thead>

                <tbody>
                  {bagroomRows.map((row) => {
                    const tag = cleanTag(row.tag || row.id);
                    const existsAtCounter = counterTagSet.has(tag);
                    const busy = deletingBagroomTag === tag;

                    return (
                      <tr
                        key={row.id}
                        style={{
                          background: existsAtCounter ? "#f0fdf4" : "#fff7ed",
                        }}
                      >
                        <td style={td}>
                          <strong>{tag}</strong>
                        </td>

                        <td style={td}>
                          {row.cartNumber || "-"}
                        </td>

                        <td style={td}>
                          <span
                            style={{
                              display: "inline-flex",
                              padding: "4px 8px",
                              borderRadius: 999,
                              background:
                                existsAtCounter ? "#dcfce7" : "#ffedd5",
                              color:
                                existsAtCounter ? "#166534" : "#9a3412",
                              border: `1px solid ${
                                existsAtCounter ? "#86efac" : "#fdba74"
                              }`,
                              fontSize: "0.75rem",
                              fontWeight: 900,
                            }}
                          >
                            {existsAtCounter ? "MATCHED" : "NO COUNTER"}
                          </span>
                        </td>

                        <td style={{ ...td, color: "#6b7280" }}>
                          {row.scannedBy?.fullName ||
                            row.scannedBy?.username ||
                            "-"}
                          {row.scannedBy?.operationalPositionLabel
                            ? ` - ${row.scannedBy.operationalPositionLabel}`
                            : ""}
                        </td>

                        <td style={{ ...td, textAlign: "right" }}>
                          {canDeleteScans && (
                            <button
                              onClick={() => deleteBagroomScan(row)}
                              disabled={busy || isFlightLoaded}
                              style={deleteButtonStyle(busy || isFlightLoaded)}
                            >
                              {busy ? "Deleting\u2026" : "Delete"}
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

function SummaryBox({
  label,
  value,
  background,
  color,
  compact = false,
}) {
  return (
    <div
      style={{
        padding: compact ? 7 : 9,
        borderRadius: 12,
        border: "1px solid #e5e7eb",
        background,
        color,
        textAlign: "center",
      }}
    >
      <div
        style={{
          fontSize: compact ? "0.66rem" : "0.72rem",
          fontWeight: 800,
        }}
      >
        {label}
      </div>

      <div
        style={{
          fontSize: compact ? "1.05rem" : "1.2rem",
          fontWeight: 900,
        }}
      >
        {value}
      </div>
    </div>
  );
}

function deleteButtonStyle(disabled) {
  return {
    padding: "5px 9px",
    borderRadius: 999,
    border: "1px solid #ef4444",
    background: disabled ? "#fca5a5" : "#ef4444",
    color: "white",
    fontWeight: 800,
    cursor: disabled ? "not-allowed" : "pointer",
    opacity: disabled ? 0.75 : 1,
  };
}

const th = {
  textAlign: "left",
  padding: "10px 8px",
  borderBottom: "1px solid #e5e7eb",
  fontSize: "0.8rem",
  textTransform: "uppercase",
  letterSpacing: "0.04em",
  color: "#6b7280",
  whiteSpace: "nowrap",
};

const td = {
  padding: "10px 8px",
  borderBottom: "1px solid #f3f4f6",
  color: "#111827",
  verticalAlign: "middle",
};
