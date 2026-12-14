import { initializeApp, cert, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

// --- INITIALIZATION ---
let db;
try {
    let keyStr = process.env.FIREBASE_SERVICE_ACCOUNT_KEY;
    if (typeof keyStr === 'string') {
        keyStr = keyStr.trim();
        if ((keyStr.startsWith("'") && keyStr.endsWith("'")) ||
            (keyStr.startsWith('"') && keyStr.endsWith('"') && !keyStr.startsWith('{"'))) {
            keyStr = keyStr.slice(1, -1);
        }
    }
    const serviceAccount = JSON.parse(keyStr);
    if (serviceAccount.private_key) {
        serviceAccount.private_key = serviceAccount.private_key.replace(/\\n/g, '\n');
    }

    if (!getApps().length) {
        initializeApp({ credential: cert(serviceAccount) });
    }
    db = getFirestore();
} catch (e) {
    console.error('Failed to initialize Firebase Admin SDK in updateReportStatus:', e);
}

// --- MAIN HANDLER FUNCTION ---
export default async function handler(request, response) {
    if (!db) {
        return response.status(500).json({ message: 'Server configuration error: Database not initialized.' });
    }
    if (request.method !== 'POST') {
        return response.status(405).json({ message: 'Method Not Allowed' });
    }

    try {
        const { reportId, newStatus, newCategory } = request.body;

        if (!reportId || (!newStatus && !newCategory)) {
            return response.status(400).json({ message: 'Missing reportId or update fields.' });
        }

        const updates = {};

        if (newStatus) {
            const validStatuses = ['Submitted', 'In Review', 'Repaired'];
            if (!validStatuses.includes(newStatus)) {
                return response.status(400).json({ message: 'Invalid status provided.' });
            }
            updates.status = newStatus;
        }

        if (newCategory) {
            const validCategories = ['pothole', 'bulk_garbage', 'waterlogging', 'open_manhole', 'road_crack', 'uneven_surface'];
            if (!validCategories.includes(newCategory)) {
                return response.status(400).json({ message: 'Invalid hazard category provided.' });
            }
            const typeMap = {
                pothole: 'Road Surface Defect',
                bulk_garbage: 'Bulk Garbage Dump',
                waterlogging: 'Road Waterlogging',
                open_manhole: 'Open / Damaged Manhole',
                road_crack: 'Road Surface Crack',
                uneven_surface: 'Uneven Road Surface'
            };
            updates.hazardCategory = newCategory;
            updates.potholeType = typeMap[newCategory];
            updates.labelCorrectedAt = new Date();
        }

        const reportRef = db.collection('reports').doc(reportId);
        await reportRef.update(updates);

        return response.status(200).json({ message: 'Report updated successfully.', updates });

    } catch (error) {
        console.error("Error updating report status:", error);
        return response.status(500).json({ message: `An internal error occurred: ${error.message}` });
    }
}
