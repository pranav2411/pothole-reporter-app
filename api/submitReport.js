// --- IMPORTS ---
import dns from 'dns';
try {
    dns.setDefaultResultOrder('ipv4first');
} catch (e) {
    // Ignore in unsupported environments
}

import { initializeApp, cert, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { geohashQueryBounds, geohashForLocation } from 'geofire-common';
import axios from 'axios';
import nodemailer from 'nodemailer';
import { createCanvas, loadImage } from '@napi-rs/canvas';

// --- VERCEL SERVERLESS CONFIGURATION ---
export const config = {
    api: {
        bodyParser: {
            sizeLimit: '4.5mb',
        },
    },
};

// --- CONFIGURATION & ENV SETUP ---
const GMAIL_USER = process.env.GMAIL_USER;
const GMAIL_APP_PASSWORD = process.env.GMAIL_APP_PASSWORD;
const MUNICIPAL_EMAIL = process.env.MUNICIPAL_EMAIL || GMAIL_USER || 'pranavkh2411@gmail.com';
const SANITATION_EMAIL = process.env.SANITATION_EMAIL || MUNICIPAL_EMAIL;
const DISCORD_WEBHOOK_URL = process.env.DISCORD_WEBHOOK_URL;
const DISCORD_SANITATION_WEBHOOK_URL = process.env.DISCORD_SANITATION_WEBHOOK_URL || DISCORD_WEBHOOK_URL;
const DUPLICATE_CHECK_RADIUS_METERS = 20;

if (!process.env.FIREBASE_SERVICE_ACCOUNT_KEY) {
    console.error('FIREBASE_SERVICE_ACCOUNT_KEY is missing from environment.');
}
if (!GMAIL_USER || !GMAIL_APP_PASSWORD) {
    console.warn('GMAIL_USER / GMAIL_APP_PASSWORD not configured. Gmail SMTP notifications disabled.');
}
if (!DISCORD_WEBHOOK_URL) {
    console.warn('DISCORD_WEBHOOK_URL not configured. Discord alerts disabled.');
}

// --- INITIALIZATION ---
let db = null;
try {
    let keyStr = process.env.FIREBASE_SERVICE_ACCOUNT_KEY;
    if (keyStr) {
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
    }
} catch (e) {
    console.error('Failed to initialize Firebase Admin SDK:', e.message);
}

const mailTransporter = (GMAIL_USER && GMAIL_APP_PASSWORD)
    ? nodemailer.createTransport({
        service: 'gmail',
        auth: { user: GMAIL_USER, pass: GMAIL_APP_PASSWORD }
    })
    : null;

// --- MAIN HANDLER FUNCTION ---
export default async function handler(request, response) {
    if (request.method !== 'POST') {
        return response.status(405).json({ message: 'Method Not Allowed' });
    }

    if (!db) {
        return response.status(500).json({
            message: 'Server configuration error: Database not initialized. Please ensure FIREBASE_SERVICE_ACCOUNT_KEY is configured.'
        });
    }

    try {
        const {
            image,
            annotatedImage: clientAnnotatedImage,
            location,
            forceSubmit,
            source,
            hazardCategory: requestedCategory,
            detections: clientDetections,
            assessment: clientAssessment,
            imageWidth,
            imageHeight
        } = request.body;

        if (!image || !location) {
            return response.status(400).json({ message: 'Missing image or location data.' });
        }

        console.log('[submitReport] Processing image for location:', location.address || location.latitude, 'source:', source);

        const detections = Array.isArray(clientDetections) ? clientDetections : [];
        const hasDetections = detections.length > 0;
        const isHazardDetected = Boolean(hasDetections || forceSubmit || source === 'dashcam_manual');

        if (!isHazardDetected) {
            return response.status(200).json({
                title: "No Hazard Detected",
                message: "Our local ONNX vision model did not detect an active pothole or bulk garbage pile. If you observe a hazard, submit manually."
            });
        }

        const hazardCategory = resolveHazardCategory(requestedCategory, detections);

        let annotatedImage = clientAnnotatedImage || image;
        if (hasDetections && !clientAnnotatedImage) {
            annotatedImage = await annotateImage(image, detections);
        }

        const computed = computeAssessment(detections, hazardCategory, imageWidth, imageHeight, clientAssessment);

        // Category-aware Duplicate Check (20m radius, same hazardCategory)
        if (location.latitude && location.longitude) {
            const duplicateReport = await findDuplicateReport(location.latitude, location.longitude, hazardCategory);
            if (duplicateReport) {
                const reportRef = db.collection('reports').doc(duplicateReport.id);
                const updatedConfirmations = (duplicateReport.confirmations || 1) + 1;
                const resolvedSeverity = (duplicateReport.severity != null && duplicateReport.severity !== 'N/A') ? duplicateReport.severity : computed.severity;
                const resolvedType = (duplicateReport.potholeType && duplicateReport.potholeType !== 'N/A') ? duplicateReport.potholeType : computed.potholeType;
                const resolvedCost = (duplicateReport.estimatedCost && duplicateReport.estimatedCost !== 'N/A') ? duplicateReport.estimatedCost : computed.estimatedCost;

                await reportRef.update({
                    confirmations: updatedConfirmations,
                    lastConfirmedAt: new Date(),
                    severity: resolvedSeverity,
                    potholeType: resolvedType,
                    estimatedCost: resolvedCost,
                    hazardCategory: duplicateReport.hazardCategory || hazardCategory
                });

                const updatedReportDetails = {
                    ...duplicateReport,
                    hazardCategory: duplicateReport.hazardCategory || hazardCategory,
                    severity: resolvedSeverity,
                    potholeType: resolvedType,
                    estimatedCost: resolvedCost,
                    confirmations: updatedConfirmations
                };
                await dispatchAlerts(updatedReportDetails, annotatedImage, image);

                const hazardWord = hazardCategory === 'bulk_garbage' ? 'bulk garbage dump' : 'pothole';
                return response.status(200).json({
                    title: "Report Confirmed!",
                    message: `Thanks for confirming! This ${hazardWord} has already been reported. We've added your verification vote.`,
                    annotatedImage,
                    hazardCategory,
                    assessment: {
                        severity: resolvedSeverity,
                        potholeType: resolvedType,
                        estimatedCost: resolvedCost
                    },
                    reportId: duplicateReport.id
                });
            }
        }

        // Keyless Open-Meteo Weather Enrichment & Firestore Save
        const weather = await getWeather(location.latitude, location.longitude);

        const newReport = {
            address: location.address || (location.latitude ? `Lat: ${location.latitude.toFixed(4)}, Lon: ${location.longitude.toFixed(4)}` : 'Jaipur Roadway'),
            latitude: location.latitude || 26.9124,
            longitude: location.longitude || 75.7873,
            geohash: location.latitude ? geohashForLocation([location.latitude, location.longitude]) : null,
            imageUrl: `data:image/jpeg;base64,${annotatedImage}`,
            status: 'Submitted',
            confirmations: 1,
            createdAt: new Date(),
            lastConfirmedAt: new Date(),
            weather: weather || "Clear (28°C)",
            hazardCategory,
            severity: computed.severity,
            estimatedCost: computed.estimatedCost,
            potholeType: computed.potholeType,
            detectionsCount: detections.length,
            source: source || 'citizen'
        };

        const docRef = await db.collection('reports').add(newReport);
        newReport.id = docRef.id;
        console.log('[submitReport] Report added to Firestore:', newReport.id, 'category:', hazardCategory);

        await dispatchAlerts(newReport, annotatedImage, image);

        const cfg = getHazardConfig(hazardCategory);
        return response.status(200).json({
            title: "Report Submitted!",
            message: `${cfg.label} detected and dispatched to ${cfg.department}.`,
            annotatedImage,
            hazardCategory,
            assessment: computed,
            reportId: newReport.id
        });

    } catch (error) {
        console.error("Error in submitReport function:", error);
        return response.status(500).json({ message: `An internal error occurred: ${error.message}` });
    }
}

// --- HELPER FUNCTIONS ---
async function dispatchAlerts(reportDetails, annotatedImageBase64, originalImageBase64) {
    await Promise.allSettled([
        sendEmailReport(reportDetails, annotatedImageBase64, originalImageBase64).catch(err => {
            console.error("Gmail SMTP error:", err.message);
        }),
        sendDiscordAlert(reportDetails, annotatedImageBase64).catch(err => {
            console.error("Discord webhook error:", err.message);
        })
    ]);
}

const HAZARD_CONFIG = {
    pothole: {
        label: 'Road Pothole',
        shortLabel: 'Pothole',
        emoji: '⚠️',
        colorHex: '#EF4444',
        discordColor: 0xEF4444,
        department: 'Road Maintenance',
        emailFrom: 'GeoPothole AI Road Dispatch',
        actionText: 'A road defect report has been filed and requires municipal inspection.',
        baseCost: 1800,
        perSeverityCost: 700,
        perBoxCost: 400,
        highType: 'Deep Road Pothole',
        normalType: 'Road Surface Defect',
        filePrefix: 'pothole'
    },
    bulk_garbage: {
        label: 'Bulk Garbage Dump',
        shortLabel: 'Bulk Garbage',
        emoji: '🗑️',
        colorHex: '#F59E0B',
        discordColor: 0xF59E0B,
        department: 'Municipal Sanitation',
        emailFrom: 'Municipal Sanitation & Waste Dispatch',
        actionText: 'A roadside bulk garbage pile has been detected and requires sanitation crew clearance.',
        baseCost: 700,
        perSeverityCost: 250,
        perBoxCost: 200,
        highType: 'Large Bulk Garbage Dump',
        normalType: 'Roadside Garbage Pile',
        filePrefix: 'garbage'
    },
    waterlogging: {
        label: 'Road Waterlogging',
        shortLabel: 'Waterlogging',
        emoji: '🌊',
        colorHex: '#0EA5E9',
        discordColor: 0x0EA5E9,
        department: 'Stormwater Drainage',
        emailFrom: 'Municipal Drainage & Flood Dispatch',
        actionText: 'Road waterlogging / flooding has been detected and requires drainage inspection.',
        baseCost: 1200,
        perSeverityCost: 450,
        perBoxCost: 300,
        highType: 'Severe Road Waterlogging',
        normalType: 'Standing Water / Drainage Block',
        filePrefix: 'waterlogging'
    },
    open_manhole: {
        label: 'Open / Damaged Manhole',
        shortLabel: 'Open Manhole',
        emoji: '🕳️',
        colorHex: '#A855F7',
        discordColor: 0xA855F7,
        department: 'Sewer & Safety Dispatch',
        emailFrom: 'Municipal Sewer & Road Safety Dispatch',
        actionText: 'An open or damaged manhole has been detected — urgent safety barricading and cover replacement required.',
        baseCost: 2500,
        perSeverityCost: 800,
        perBoxCost: 500,
        highType: 'Uncovered / Critical Manhole',
        normalType: 'Damaged Manhole Cover',
        filePrefix: 'manhole'
    },
    road_crack: {
        label: 'Road Surface Crack',
        shortLabel: 'Road Crack',
        emoji: '⚡',
        colorHex: '#EAB308',
        discordColor: 0xEAB308,
        department: 'Road Maintenance',
        emailFrom: 'GeoPothole AI Road Dispatch',
        actionText: 'A road surface crack has been detected by the road grid scanner and requires preventive sealing.',
        baseCost: 800,
        perSeverityCost: 300,
        perBoxCost: 150,
        highType: 'Severe Alligator Crack',
        normalType: 'Longitudinal Road Crack',
        filePrefix: 'crack'
    },
    uneven_surface: {
        label: 'Uneven Road Surface',
        shortLabel: 'Uneven Surface',
        emoji: '〰️',
        colorHex: '#F97316',
        discordColor: 0xF97316,
        department: 'Road Maintenance',
        emailFrom: 'GeoPothole AI Road Dispatch',
        actionText: 'An uneven / rough road surface patch has been detected and requires resurfacing inspection.',
        baseCost: 1400,
        perSeverityCost: 500,
        perBoxCost: 250,
        highType: 'Severe Rough Asphalt',
        normalType: 'Uneven Road Patch',
        filePrefix: 'uneven'
    }
};

function getHazardConfig(cat) {
    return HAZARD_CONFIG[cat] || HAZARD_CONFIG.pothole;
}

function resolveHazardCategory(requestedCategory, detections) {
    if (requestedCategory && HAZARD_CONFIG[requestedCategory]) {
        return requestedCategory;
    }
    if (detections.length > 0) {
        const top = [...detections].sort((a, b) => (b.confidence || 0) - (a.confidence || 0))[0];
        if (top.class && HAZARD_CONFIG[top.class]) return top.class;
    }
    return 'pothole';
}

function computeAssessment(detections, hazardCategory, imgW = 640, imgH = 480, clientAssessment = null) {
    const cfg = getHazardConfig(hazardCategory);
    if (clientAssessment && clientAssessment.severity != null && !isNaN(parseFloat(clientAssessment.severity))) {
        return {
            severity: Math.min(10, Math.max(1, parseFloat(clientAssessment.severity))),
            potholeType: clientAssessment.potholeType || cfg.normalType,
            estimatedCost: clientAssessment.estimatedCost || `${cfg.baseCost.toLocaleString('en-IN')} INR`
        };
    }

    const frameArea = Math.max(1, (imgW || 640) * (imgH || 480));
    let maxConf = 0.6;
    let totalAreaRatio = 0;

    for (const d of detections) {
        if ((d.confidence || 0) > maxConf) maxConf = d.confidence;
        const boxArea = (d.width || 80) * (d.height || 60);
        totalAreaRatio += boxArea / frameArea;
    }

    let severity = hazardCategory === 'open_manhole' ? 8.0 : 5.5;
    if (detections.length > 0) {
        const areaScore = Math.min(4.0, totalAreaRatio * 18);
        const confScore = maxConf * 3.5;
        const countBonus = Math.min(1.5, (detections.length - 1) * 0.6);
        const manholeBoost = hazardCategory === 'open_manhole' ? 1.5 : 0;
        severity = Math.round(Math.min(10, Math.max(2, 1.5 + areaScore + confScore + countBonus + manholeBoost)) * 10) / 10;
    }

    const rawCost = cfg.baseCost + severity * cfg.perSeverityCost + Math.min(detections.length, 4) * cfg.perBoxCost;
    const roundedCost = Math.round(rawCost / 100) * 100;
    return {
        severity,
        potholeType: severity >= 7 ? cfg.highType : cfg.normalType,
        estimatedCost: `${roundedCost.toLocaleString('en-IN')} INR`
    };
}

async function sendEmailReport(reportDetails, annotatedImageBase64, originalImageBase64) {
    if (!mailTransporter) {
        console.log('Gmail SMTP not configured. Skipping email dispatch.');
        return;
    }

    const { address, confirmations, latitude, longitude, hazardCategory } = reportDetails;
    const cfg = getHazardConfig(hazardCategory);
    const isGarbage = hazardCategory === 'bulk_garbage';
    const severity = (reportDetails.severity != null && reportDetails.severity !== 'N/A') ? reportDetails.severity : 6;
    const potholeType = (reportDetails.potholeType && reportDetails.potholeType !== 'N/A') ? reportDetails.potholeType : cfg.normalType;
    const estimatedCost = (reportDetails.estimatedCost && reportDetails.estimatedCost !== 'N/A') ? reportDetails.estimatedCost : `${cfg.baseCost.toLocaleString('en-IN')} INR`;
    const isUpdate = (confirmations || 1) > 1;
    const googleMapsLink = (latitude && longitude) ? `https://www.google.com/maps?q=${latitude},${longitude}` : null;

    const targetEmail = isGarbage ? SANITATION_EMAIL : MUNICIPAL_EMAIL;

    const subject = isUpdate
        ? `${cfg.label} Confirmed: ${address || 'New Report'}`
        : `New ${cfg.label} Reported: ${address || 'New Report'}`;

    const htmlBody = `
        <div style="font-family: Arial, sans-serif; line-height: 1.6; color: #333;">
            <h1>${isUpdate ? `${cfg.label} Confirmation Update` : `New ${cfg.label} Report`}</h1>
            <p>${cfg.actionText}</p>
            <h2>Report Details:</h2>
            <ul>
                <li><strong>Hazard Category:</strong> ${cfg.label}</li>
                <li><strong>Department:</strong> ${cfg.department}</li>
                <li><strong>Location:</strong> ${address || 'Address not available'}</li>
                ${googleMapsLink ? `<li><strong>Map Link:</strong> <a href="${googleMapsLink}">View on Google Maps</a></li>` : ''}
                <li><strong>Total Confirmations:</strong> ${confirmations}</li>
            </ul>
            <h2>Automated Vision Assessment:</h2>
            <ul>
                <li><strong>Severity Score:</strong> ${severity}/10</li>
                <li><strong>Classification:</strong> ${potholeType}</li>
                <li><strong>Estimated Clearance/Repair Cost:</strong> ${estimatedCost}</li>
            </ul>
            <p>The original uploaded image and an AI-annotated version are attached for visual confirmation.</p>
            <hr>
            <p style="font-size: 0.8em; color: #888;">Automated dispatch from ${cfg.emailFrom}.</p>
        </div>
    `;

    await mailTransporter.sendMail({
        from: `"${cfg.emailFrom}" <${GMAIL_USER}>`,
        to: targetEmail,
        subject,
        html: htmlBody,
        attachments: [
            {
                filename: `${cfg.filePrefix}_detected.jpg`,
                content: Buffer.from(annotatedImageBase64, 'base64'),
                contentType: 'image/jpeg'
            },
            {
                filename: `${cfg.filePrefix}_original.jpg`,
                content: Buffer.from(originalImageBase64, 'base64'),
                contentType: 'image/jpeg'
            }
        ]
    });
    console.log('Gmail SMTP alert sent to', targetEmail, 'for:', address);
}

async function sendDiscordAlert(reportDetails, annotatedImageBase64) {
    const cfg = getHazardConfig(reportDetails.hazardCategory);
    const isGarbage = reportDetails.hazardCategory === 'bulk_garbage';
    const webhookUrl = isGarbage ? DISCORD_SANITATION_WEBHOOK_URL : DISCORD_WEBHOOK_URL;
    if (!webhookUrl) return;

    const { address, severity, estimatedCost, potholeType, confirmations, latitude, longitude, weather } = reportDetails;
    const isUpdate = (confirmations || 1) > 1;
    const googleMapsLink = (latitude && longitude) ? `https://www.google.com/maps?q=${latitude},${longitude}` : null;
    const titlePrefix = `${cfg.emoji} ${cfg.label}`;

    const embed = {
        title: isUpdate ? `${titlePrefix} Confirmed (#${confirmations})` : `${titlePrefix} Detected`,
        color: cfg.discordColor,
        fields: [
            { name: 'Location', value: address || 'Unknown', inline: false },
            { name: 'Classification', value: potholeType || cfg.label, inline: true },
            { name: 'Severity', value: `${severity || 6}/10`, inline: true },
            { name: 'Est. Cost', value: estimatedCost || 'N/A', inline: true },
            { name: 'Weather', value: weather || 'N/A', inline: true }
        ],
        timestamp: new Date().toISOString()
    };

    if (googleMapsLink) {
        embed.url = googleMapsLink;
        embed.fields.push({ name: 'Map', value: `[Open in Google Maps](${googleMapsLink})`, inline: true });
    }

    const filename = `${cfg.filePrefix}_detected.jpg`;
    embed.image = { url: `attachment://${filename}` };

    const form = new FormData();
    form.append('payload_json', JSON.stringify({ embeds: [embed] }));
    const imgBuffer = Buffer.from(annotatedImageBase64, 'base64');
    form.append('files[0]', new Blob([imgBuffer], { type: 'image/jpeg' }), filename);

    const res = await fetch(webhookUrl, { method: 'POST', body: form });
    if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`Discord HTTP ${res.status}: ${errText}`);
    }
    console.log('Discord webhook alert sent for:', address);
}

async function findDuplicateReport(lat, lon, hazardCategory = 'pothole') {
    if (!lat || !lon) return null;
    try {
        const radiusInM = DUPLICATE_CHECK_RADIUS_METERS;
        const bounds = geohashQueryBounds([lat, lon], radiusInM);

        const promises = bounds.map(b => {
            const q = db.collection('reports')
                .orderBy('geohash')
                .startAt(b[0])
                .endAt(b[1]);
            return q.get();
        });

        const snapshots = await Promise.all(promises);
        const matchingDocs = [];
        snapshots.forEach(snap => {
            snap.forEach(doc => {
                matchingDocs.push({ id: doc.id, ...doc.data() });
            });
        });

        const unrepairedSameCategory = matchingDocs.filter(doc =>
            doc.status !== 'Repaired' && (doc.hazardCategory || 'pothole') === hazardCategory
        );

        const center = { lat, lon };
        for (const doc of unrepairedSameCategory) {
            const distanceInKm = haversineDistance(center, { lat: doc.latitude, lon: doc.longitude });
            if (distanceInKm * 1000 <= radiusInM) {
                return doc;
            }
        }
    } catch (e) {
        console.warn("Duplicate report check skipped due to error:", e.message);
    }
    return null;
}

function mapWeatherCode(code) {
    if (code === 0) return 'Clear';
    if (code <= 3) return 'Cloudy';
    if (code === 45 || code === 48) return 'Fog';
    if (code >= 51 && code <= 67) return 'Rain';
    if (code >= 71 && code <= 77) return 'Snow';
    if (code >= 80 && code <= 82) return 'Showers';
    if (code >= 95) return 'Thunderstorm';
    return 'Clear';
}

async function getWeather(lat, lon) {
    if (!lat || !lon) return "Clear (28°C)";
    try {
        const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current_weather=true`;
        const response = await axios.get(url, { timeout: 4000 });
        const cw = response.data?.current_weather;
        if (cw) {
            return `${mapWeatherCode(cw.weathercode)} (${cw.temperature}°C)`;
        }
        return "Clear (28°C)";
    } catch (e) {
        console.warn("Open-Meteo weather fetch failed:", e.message);
        return "Clear (28°C)";
    }
}

async function annotateImage(base64Image, predictions) {
    try {
        const image = await loadImage(`data:image/jpeg;base64,${base64Image}`);
        const canvas = createCanvas(image.width, image.height);
        const ctx = canvas.getContext('2d');
        ctx.drawImage(image, 0, 0);

        ctx.lineWidth = 4;
        ctx.font = 'bold 18px sans-serif';

        predictions.forEach(p => {
            const cfg = getHazardConfig(p.class);
            const color = cfg.colorHex;
            const x = p.x - p.width / 2;
            const y = p.y - p.height / 2;

            ctx.strokeStyle = color;
            ctx.strokeRect(x, y, p.width, p.height);

            const label = `${cfg.shortLabel} (${((p.confidence || 0.5) * 100).toFixed(0)}%)`;
            const textW = ctx.measureText(label).width + 12;
            const labelY = Math.max(0, y - 24);
            ctx.fillStyle = color;
            ctx.fillRect(Math.max(0, x), labelY, textW, 22);
            ctx.fillStyle = '#FFFFFF';
            ctx.fillText(label, Math.max(4, x + 6), labelY + 16);
        });

        return canvas.toDataURL('image/jpeg', 0.8).split(',')[1];
    } catch (error) {
        console.error('Failed to annotate image:', error.message);
        return base64Image;
    }
}

function haversineDistance(coords1, coords2) {
    function toRad(x) { return x * Math.PI / 180; }
    const R = 6371;
    const dLat = toRad(coords2.lat - coords1.lat);
    const dLon = toRad(coords2.lon - coords1.lon);
    const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
              Math.cos(toRad(coords1.lat)) * Math.cos(toRad(coords2.lat)) *
              Math.sin(dLon / 2) * Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
}
