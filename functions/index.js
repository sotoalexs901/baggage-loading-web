const functions = require('firebase-functions/v1');
const admin = require('firebase-admin');
const vision = require('@google-cloud/vision');

if (!admin.apps.length) {
  admin.initializeApp();
}

const db = admin.firestore();
const storage = admin.storage();
const visionClient = new vision.ImageAnnotatorClient();
const REGION = 'us-east4';

function normalizeRole(value) {
  return String(value || '').trim().toLowerCase();
}

function assertManager(data) {
  const role = normalizeRole(data && data.userRole);
  const allowed = [
    'station_manager',
    'duty_manager',
    'duty_managers',
    'supervisor',
    'gate_controller',
  ];

  if (!allowed.includes(role)) {
    throw new functions.https.HttpsError(
      'permission-denied',
      'Your role is not allowed to perform this action.'
    );
  }

  return role;
}

function assertBingoOperator(data) {
  const role = normalizeRole(data && data.userRole);
  const allowed = [
    'station_manager',
    'duty_manager',
    'duty_managers',
    'supervisor',
    'gate_controller',
    'agent',
  ];

  if (!allowed.includes(role)) {
    throw new functions.https.HttpsError(
      'permission-denied',
      'Your role is not allowed to analyze a Bingo Sheet.'
    );
  }

  return role;
}

function extractTenDigitTags(text) {
  const source = String(text || '');
  const candidates = source.match(/(?<!\d)\d(?:[ \t-]*\d){9}(?!\d)/g) || [];

  return Array.from(
    new Set(
      candidates
        .map((value) => value.replace(/\D/g, ''))
        .filter((value) => /^\d{10}$/.test(value))
    )
  );
}

function buildActor(data) {
  return {
    username: data && data.username ? data.username : null,
    role: data && data.userRole ? data.userRole : null,
    fullName: data && data.employeeFullName ? data.employeeFullName : null,
    operationalPosition:
      data && data.operationalPosition ? data.operationalPosition : null,
    operationalPositionLabel:
      data && data.operationalPositionLabel
        ? data.operationalPositionLabel
        : null,
  };
}

async function deleteCollectionDocs(collectionRef, batchSize = 400) {
  let deleted = 0;

  while (true) {
    const snap = await collectionRef.limit(batchSize).get();
    if (snap.empty) break;

    const batch = db.batch();
    snap.docs.forEach((docSnap) => batch.delete(docSnap.ref));
    await batch.commit();
    deleted += snap.size;

    if (snap.size < batchSize) break;
  }

  return deleted;
}

async function deleteBagTagDocumentAndEvents(tagDocRef) {
  let deletedEvents = 0;

  try {
    deletedEvents = await deleteCollectionDocs(tagDocRef.collection('events'));
  } catch (error) {
    console.warn('Unable to delete bag tag events:', tagDocRef.id, error);
  }

  try {
    await tagDocRef.delete();
  } catch (error) {
    console.warn('Unable to delete bag tag document:', tagDocRef.id, error);
  }

  return deletedEvents;
}

async function deleteGlobalBagTagsForFlight(flightId) {
  const bagTagsRef = db.collection('bagTags');
  const candidateFields = ['flightId', 'currentFlightId', 'lastFlightId'];
  const refs = new Map();

  for (const field of candidateFields) {
    try {
      const snap = await bagTagsRef.where(field, '==', flightId).get();
      snap.docs.forEach((docSnap) => refs.set(docSnap.ref.path, docSnap.ref));
    } catch (error) {
      console.warn(`Bag tag lookup failed for ${field}:`, error);
    }
  }

  let deletedBagTags = 0;
  let deletedBagTagEvents = 0;

  for (const tagRef of refs.values()) {
    deletedBagTagEvents += await deleteBagTagDocumentAndEvents(tagRef);
    deletedBagTags += 1;
  }

  return { deletedBagTags, deletedBagTagEvents };
}

async function deleteStorageForFlight(flightId) {
  let deletedFiles = 0;

  try {
    const bucket = storage.bucket();
    const prefixes = [
      `flights/${flightId}/`,
      `flightReports/${flightId}/`,
      `reports/${flightId}/`,
    ];

    for (const prefix of prefixes) {
      try {
        const [files] = await bucket.getFiles({ prefix });
        for (const file of files) {
          try {
            await file.delete({ ignoreNotFound: true });
            deletedFiles += 1;
          } catch (error) {
            console.warn('Storage delete failed:', file.name, error);
          }
        }
      } catch (error) {
        console.warn('Storage prefix lookup failed:', prefix, error);
      }
    }
  } catch (error) {
    console.warn('Storage cleanup skipped:', error);
  }

  return deletedFiles;
}

async function deleteFlightData(flightId) {
  const flightRef = db.collection('flights').doc(flightId);
  const flightSnap = await flightRef.get();

  if (!flightSnap.exists) {
    throw new functions.https.HttpsError('not-found', 'Flight was not found.');
  }

  const flightData = flightSnap.data() || {};
  const subcollections = [
    'counterScans',
    'bagroomScans',
    'aircraftScans',
    'gateBagScans',
    'manifest',
    'manifestTags',
    'reports',
  ];

  const deletedSubcollections = {};
  for (const name of subcollections) {
    deletedSubcollections[name] = await deleteCollectionDocs(
      flightRef.collection(name)
    );
  }

  const bagTagCleanup = await deleteGlobalBagTagsForFlight(flightId);
  const deletedStorageFiles = await deleteStorageForFlight(flightId);

  await flightRef.delete();

  return {
    flightId,
    flightNumber: flightData.flightNumber || null,
    flightDate: flightData.flightDate || null,
    deletedSubcollections,
    deletedBagTags: bagTagCleanup.deletedBagTags,
    deletedBagTagEvents: bagTagCleanup.deletedBagTagEvents,
    deletedStorageFiles,
  };
}

exports.blcsFunctionHealth = functions
  .region(REGION)
  .https.onCall(async () => ({
    ok: true,
    version: 'BLCS-BACKEND-V3',
    region: REGION,
    message: 'Backend is working.',
    timestamp: new Date().toISOString(),
  }));

exports.reopenFlight = functions
  .region(REGION)
  .https.onCall(async (data) => {
    assertManager(data);

    const flightId = String((data && data.flightId) || '').trim();
    if (!flightId) {
      throw new functions.https.HttpsError(
        'invalid-argument',
        'flightId is required.'
      );
    }

    const flightRef = db.collection('flights').doc(flightId);
    const flightSnap = await flightRef.get();

    if (!flightSnap.exists) {
      throw new functions.https.HttpsError('not-found', 'Flight was not found.');
    }

    const flight = flightSnap.data() || {};
    const currentStatus = String(flight.status || '').trim().toUpperCase();

    if (currentStatus !== 'LOADED') {
      throw new functions.https.HttpsError(
        'failed-precondition',
        `Only LOADED flights can be reopened. Current status: ${
          currentStatus || 'UNKNOWN'
        }.`
      );
    }

    const actor = buildActor(data);
    const batch = db.batch();

    batch.update(flightRef, {
      status: 'LOADING',
      reopenedAt: admin.firestore.FieldValue.serverTimestamp(),
      reopenedBy: actor,
      loadingCompletedAt: admin.firestore.FieldValue.delete(),
      loadedAt: admin.firestore.FieldValue.delete(),
    });

    const reportRef = flightRef.collection('reports').doc();
    batch.set(reportRef, {
      type: 'REOPEN_FLIGHT',
      reason:
        (data && data.reason) || 'Flight reopened from Flights page.',
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      createdBy: actor,
      previousStatus: currentStatus,
      newStatus: 'LOADING',
    });

    await batch.commit();

    return {
      ok: true,
      flightId,
      flightNumber: flight.flightNumber || null,
      previousStatus: currentStatus,
      status: 'LOADING',
    };
  });

exports.deleteFlightCascade = functions
  .region(REGION)
  .runWith({ timeoutSeconds: 540, memory: '1GB' })
  .https.onCall(async (data) => {
    assertManager(data);

    const flightId = String((data && data.flightId) || '').trim();
    if (!flightId) {
      throw new functions.https.HttpsError(
        'invalid-argument',
        'flightId is required.'
      );
    }

    try {
      const result = await deleteFlightData(flightId);
      console.log('deleteFlightCascade success:', result);
      return { ok: true, ...result };
    } catch (error) {
      console.error('deleteFlightCascade failed:', error);

      if (error instanceof functions.https.HttpsError) {
        throw error;
      }

      throw new functions.https.HttpsError(
        'internal',
        (error && error.message) || 'Unable to delete flight.'
      );
    }
  });

exports.deleteLoadedFlightsByMonth = functions
  .region(REGION)
  .runWith({ timeoutSeconds: 540, memory: '1GB' })
  .https.onCall(async (data) => {
    const role = normalizeRole(data && data.userRole);

    if (role !== 'station_manager') {
      throw new functions.https.HttpsError(
        'permission-denied',
        'Only Station Manager can delete a full month.'
      );
    }

    const year = Number(data && data.year);
    const month = Number(data && data.month);

    if (
      !Number.isInteger(year) ||
      year < 2000 ||
      year > 2200 ||
      !Number.isInteger(month) ||
      month < 1 ||
      month > 12
    ) {
      throw new functions.https.HttpsError(
        'invalid-argument',
        'A valid year and month are required.'
      );
    }

    const monthText = `${year}-${String(month).padStart(2, '0')}`;
    const startDate = `${monthText}-01`;
    const nextMonthDate = new Date(year, month, 1);
    const nextYear = nextMonthDate.getFullYear();
    const nextMonth = String(nextMonthDate.getMonth() + 1).padStart(2, '0');
    const endExclusive = `${nextYear}-${nextMonth}-01`;

    try {
      const snap = await db
        .collection('flights')
        .where('flightDate', '>=', startDate)
        .where('flightDate', '<', endExclusive)
        .get();

      const loadedFlights = snap.docs.filter((docSnap) => {
        const status = String((docSnap.data() || {}).status || '')
          .trim()
          .toUpperCase();
        return status === 'LOADED';
      });

      const deleted = [];
      let totalBagTags = 0;
      let totalBagTagEvents = 0;
      let totalStorageFiles = 0;

      for (const flightDoc of loadedFlights) {
        const result = await deleteFlightData(flightDoc.id);
        deleted.push(result);
        totalBagTags += result.deletedBagTags || 0;
        totalBagTagEvents += result.deletedBagTagEvents || 0;
        totalStorageFiles += result.deletedStorageFiles || 0;
      }

      return {
        ok: true,
        month: monthText,
        deletedFlights: deleted.length,
        deletedBagTags: totalBagTags,
        deletedBagTagEvents: totalBagTagEvents,
        deletedStorageFiles: totalStorageFiles,
        flights: deleted.map((item) => ({
          flightId: item.flightId,
          flightNumber: item.flightNumber,
          flightDate: item.flightDate,
        })),
      };
    } catch (error) {
      console.error('deleteLoadedFlightsByMonth failed:', error);

      if (error instanceof functions.https.HttpsError) {
        throw error;
      }

      throw new functions.https.HttpsError(
        'internal',
        (error && error.message) ||
          'Unable to delete loaded flights for the selected month.'
          );
        }
      }
    );


exports.analyzeBingoSheet = functions
  .region(REGION)
  .runWith({ timeoutSeconds: 90, memory: '1GB' })
  .https.onCall(async (data) => {
    assertBingoOperator(data);

    const storagePath = String((data && data.storagePath) || '').trim();
    const flightId = String((data && data.flightId) || '').trim();

    if (!storagePath || !flightId) {
      throw new functions.https.HttpsError(
        'invalid-argument',
        'storagePath and flightId are required.'
      );
    }

    if (flightId.includes("/") || !storagePath.startsWith(`flights/${flightId}/bingoSheets/`) || storagePath.split("/").length !== 4) {
      throw new functions.https.HttpsError(
        'permission-denied',
        'The Bingo Sheet image does not belong to this flight.'
      );
    }

    try {
      const bucket = storage.bucket();
      const file = bucket.file(storagePath);
      const [exists] = await file.exists();

      if (!exists) {
        throw new functions.https.HttpsError(
          'not-found',
          'Bingo Sheet image was not found.'
        );
      }

      const [metadata] = await file.getMetadata();
      if (!String(metadata.contentType || '').startsWith('image/') ||
          metadata.metadata?.flightId !== flightId || metadata.metadata?.source !== 'COUNTER_CLOSE_BINGO' ||
          Number(metadata.size) > 20 * 1024 * 1024) {
        throw new functions.https.HttpsError('invalid-argument', 'Select a Bingo Sheet photo up to 20 MB.');
      }
      const [buffer] = await file.download();

      const [result] = await visionClient.documentTextDetection({
        image: { content: buffer },
      });

      const text =
        (result &&
          result.fullTextAnnotation &&
          result.fullTextAnnotation.text) ||
        (result &&
          result.textAnnotations &&
          result.textAnnotations[0] &&
          result.textAnnotations[0].description) ||
        '';

      const tags = extractTenDigitTags(text);

      return {
        ok: true,
        flightId,
        storagePath,
        tagCount: tags.length,
        tags,
      };
    } catch (error) {
      console.error('analyzeBingoSheet failed:', error);

      if (error instanceof functions.https.HttpsError) {
        throw error;
      }

      throw new functions.https.HttpsError(
        'internal',
        (error && error.message) ||
          'Unable to analyze Bingo Sheet image.'
      );
    }
  });
