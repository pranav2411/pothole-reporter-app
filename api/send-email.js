// --- IMPORTS ---
import nodemailer from 'nodemailer';

export default async function handler(request, response) {
    if (request.method !== 'POST') {
        return response.status(405).json({ message: 'Method Not Allowed' });
    }

    const gmailUser = process.env.GMAIL_USER;
    const gmailPass = process.env.GMAIL_APP_PASSWORD;

    if (!gmailUser || !gmailPass) {
        console.error('GMAIL_USER or GMAIL_APP_PASSWORD environment variable not set.');
        return response.status(500).json({ message: 'Server configuration error: Missing Gmail SMTP credentials.' });
    }

    const { to, subject, html } = request.body;
    if (!to || !subject || !html) {
        return response.status(400).json({ message: 'Missing required email fields (to, subject, or html).' });
    }

    try {
        const transporter = nodemailer.createTransport({
            service: 'gmail',
            auth: {
                user: gmailUser,
                pass: gmailPass
            }
        });

        const info = await transporter.sendMail({
            from: `"GeoPothole AI Dispatch" <${gmailUser}>`,
            to,
            subject,
            html
        });

        return response.status(200).json({ message: 'Email sent successfully via Gmail SMTP!', messageId: info.messageId });
    } catch (error) {
        console.error('Error sending email via Gmail SMTP:', error);
        return response.status(500).json({ message: 'Failed to send email.', error: error.message });
    }
}
