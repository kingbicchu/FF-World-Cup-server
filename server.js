// ============================================================
// FF WorldCup Backend Server - Render.com
// ============================================================

const express = require('express');
const cors = require('cors');
const dotenv = require('dotenv');
const admin = require('firebase-admin');
const { createClient } = require('@supabase/supabase-js');
const NodeMediaServer = require('node-media-server');

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3000;

// ============================================================
// MIDDLEWARE
// ============================================================
app.use(cors({
    origin: '*',
    methods: ['GET', 'POST', 'PUT', 'DELETE'],
    allowedHeaders: ['Content-Type', 'Authorization']
}));
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// ============================================================
// FIREBASE ADMIN INIT
// ============================================================
let firebaseApp;
try {
    // Render environment variables থেকে service account JSON পড়া
    const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || '{}');
    
    if (serviceAccount && serviceAccount.project_id) {
        firebaseApp = admin.initializeApp({
            credential: admin.credential.cert(serviceAccount),
            databaseURL: process.env.FIREBASE_DATABASE_URL
        });
        console.log('✅ Firebase Admin initialized successfully');
    } else {
        console.warn('⚠️ Firebase Service Account not found. Using default config.');
        firebaseApp = admin.initializeApp({
            projectId: process.env.FIREBASE_PROJECT_ID,
            databaseURL: process.env.FIREBASE_DATABASE_URL
        });
    }
} catch (error) {
    console.error('❌ Firebase Admin init error:', error.message);
}

const db = admin.database();

// ============================================================
// SUPABASE INIT
// ============================================================
let supabaseClient = null;
try {
    const supabaseUrl = process.env.SUPABASE_URL;
    const supabaseKey = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_ANON_KEY;
    
    if (supabaseUrl && supabaseKey) {
        supabaseClient = createClient(supabaseUrl, supabaseKey);
        console.log('✅ Supabase initialized successfully');
    } else {
        console.warn('⚠️ Supabase credentials not found');
    }
} catch (error) {
    console.error('❌ Supabase init error:', error.message);
}

// ============================================================
// NODE MEDIA SERVER (RTMP STREAMING)
// ============================================================
const nmsConfig = {
    rtmp: {
        port: 1935,
        chunk_size: 60000,
        gop_cache: true,
        ping: 30,
        ping_timeout: 60
    },
    http: {
        port: 8000,
        allow_origin: '*'
    },
    trans: {
        ffmpeg: '/usr/bin/ffmpeg',
        tasks: [
            {
                app: 'live',
                hls: true,
                hlsFlags: '[hls_time=2:hls_list_size=3:hls_flush_interval=1]',
                dash: true,
                dashFlags: '[f=dash:window_size=3:extra_window_size=5]'
            }
        ]
    }
};

let nms = null;

// শুধু তখনই চালাব যখন RTMP_STREAM_ENABLED=true
if (process.env.RTMP_STREAM_ENABLED === 'true') {
    try {
        nms = new NodeMediaServer(nmsConfig);
        nms.run();
        console.log('✅ Node Media Server started on port 1935 (RTMP)');
    } catch (error) {
        console.error('❌ NMS start error:', error.message);
    }
}

// ============================================================
// API ROUTES
// ============================================================

// ✅ Health Check
app.get('/api/health', (req, res) => {
    res.json({
        status: 'OK',
        timestamp: new Date().toISOString(),
        firebase: !!firebaseApp,
        supabase: !!supabaseClient,
        rtmp: !!nms
    });
});

// ✅ Get All Users (Admin)
app.get('/api/users', async (req, res) => {
    try {
        const snapshot = await db.ref('users').once('value');
        const users = snapshot.val();
        res.json({ success: true, data: users || {} });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// ✅ Get Online Users
app.get('/api/online-users', async (req, res) => {
    try {
        const snapshot = await db.ref('onlineUsers').once('value');
        const online = snapshot.val();
        res.json({ success: true, data: online || {} });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// ✅ Get Payment Requests
app.get('/api/payments', async (req, res) => {
    try {
        const snapshot = await db.ref('paymentRequests').once('value');
        const payments = snapshot.val();
        res.json({ success: true, data: payments || {} });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// ✅ Update Payment Status
app.post('/api/payments/update', async (req, res) => {
    try {
        const { paymentId, status, passkey } = req.body;
        
        if (!paymentId) {
            return res.status(400).json({ success: false, error: 'paymentId required' });
        }
        
        const updates = {
            status: status || 'completed',
            verified: status === 'completed' ? true : false,
            verifiedAt: Date.now()
        };
        
        if (passkey) {
            updates.passkey = passkey;
        }
        
        await db.ref('paymentRequests/' + paymentId).update(updates);
        
        res.json({ success: true, message: 'Payment updated' });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// ✅ Delete Payment (with Supabase storage cleanup)
app.delete('/api/payments/:paymentId', async (req, res) => {
    try {
        const { paymentId } = req.params;
        
        // Get payment data first
        const snapshot = await db.ref('paymentRequests/' + paymentId).once('value');
        const data = snapshot.val();
        
        // Delete from Firebase
        await db.ref('paymentRequests/' + paymentId).remove();
        
        // Delete from Supabase storage if exists
        if (data && data.storagePath && supabaseClient) {
            try {
                const { error } = await supabaseClient.storage
                    .from('ffworldcup')
                    .remove([data.storagePath]);
                    
                if (error) {
                    console.warn('Supabase delete warning:', error);
                } else {
                    console.log('✅ Supabase file deleted:', data.storagePath);
                }
            } catch (supaError) {
                console.warn('Supabase delete error:', supaError);
            }
        }
        
        res.json({ success: true, message: 'Payment deleted' });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// ✅ Generate Passkey (Admin)
app.post('/api/passkey/generate', async (req, res) => {
    try {
        const { userId, userEmail, type } = req.body;
        
        if (!userId) {
            return res.status(400).json({ success: false, error: 'userId required' });
        }
        
        const passkey = String(Math.floor(100000 + Math.random() * 900000));
        const createdAt = Date.now();
        let expiryTime = null;
        
        if (type === 'one_day') {
            const now = new Date();
            const expiry = new Date(now);
            expiry.setHours(2, 45, 0, 0);
            if (now.getTime() > expiry.getTime()) {
                expiry.setDate(expiry.getDate() + 1);
            }
            expiryTime = expiry.getTime();
        } else {
            expiryTime = createdAt + (60 * 24 * 60 * 60 * 1000);
        }
        
        await db.ref('passkeys/' + passkey).set({
            type: type || 'all_day',
            used: false,
            createdAt: createdAt,
            expiryTime: expiryTime,
            generatedFor: userId,
            userEmail: userEmail || 'unknown'
        });
        
        // Save to user's passkeyInfo
        await db.ref('users/' + userId + '/passkeyInfo').set({
            passkey: passkey,
            type: type || 'all_day',
            verifiedAt: Date.now()
        });
        
        res.json({ success: true, passkey, type: type || 'all_day', expiryTime });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// ✅ Validate Passkey
app.post('/api/passkey/validate', async (req, res) => {
    try {
        const { passkey } = req.body;
        
        if (!passkey || passkey.length !== 6) {
            return res.status(400).json({ success: false, error: 'Invalid passkey' });
        }
        
        const snapshot = await db.ref('passkeys/' + passkey).once('value');
        const data = snapshot.val();
        
        if (!data) {
            return res.status(404).json({ success: false, error: 'Passkey not found' });
        }
        
        if (data.used) {
            return res.status(400).json({ success: false, error: 'Passkey already used' });
        }
        
        const now = Date.now();
        let isValid = false;
        
        if (data.type === 'one_day') {
            const expiry = new Date();
            expiry.setHours(2, 45, 0, 0);
            if (now.getTime() > expiry.getTime()) {
                expiry.setDate(expiry.getDate() + 1);
            }
            isValid = now < expiry.getTime();
        } else {
            const expiry = data.createdAt + (60 * 24 * 60 * 60 * 1000);
            isValid = now < expiry;
        }
        
        res.json({ success: true, valid: isValid, type: data.type, data });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// ✅ Get Live Stream Status
app.get('/api/stream/status', async (req, res) => {
    try {
        const snapshot = await db.ref('liveStream').once('value');
        const data = snapshot.val();
        res.json({ success: true, data: data || { isLive: false } });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// ✅ Update Live Stream (Admin)
app.post('/api/stream/update', async (req, res) => {
    try {
        const { title, description, url, isLive } = req.body;
        
        await db.ref('liveStream').set({
            currentUrl: url || '',
            title: title || 'FF WorldCup 2026',
            description: description || 'Live Stream',
            isLive: isLive || false,
            timestamp: Date.now()
        });
        
        res.json({ success: true, message: 'Stream updated' });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// ✅ Get Timer Status
app.get('/api/timer/status', async (req, res) => {
    try {
        const snapshot = await db.ref('admin/timer').once('value');
        const data = snapshot.val();
        res.json({ success: true, data: data || { active: false } });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// ✅ Update Timer (Admin)
app.post('/api/timer/update', async (req, res) => {
    try {
        const { active, totalSeconds } = req.body;
        
        await db.ref('admin/timer').set({
            active: active || false,
            startTime: active ? Date.now() : 0,
            totalSeconds: totalSeconds || 0
        });
        
        res.json({ success: true, message: 'Timer updated' });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// ✅ Get Posts
app.get('/api/posts', async (req, res) => {
    try {
        const snapshot = await db.ref('admin/posts').once('value');
        const posts = snapshot.val();
        res.json({ success: true, data: posts || {} });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// ✅ Create Post (Admin)
app.post('/api/posts/create', async (req, res) => {
    try {
        const { title, content, fileUrl, fileType } = req.body;
        
        const postData = {
            id: Date.now(),
            title: title || 'New Post',
            content: content || '',
            fileUrl: fileUrl || '',
            fileType: fileType || 'image',
            timestamp: Date.now()
        };
        
        const newRef = await db.ref('admin/posts').push(postData);
        
        res.json({ success: true, message: 'Post created', id: newRef.key });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// ✅ Delete Post
app.delete('/api/posts/:postId', async (req, res) => {
    try {
        const { postId } = req.params;
        await db.ref('admin/posts/' + postId).remove();
        res.json({ success: true, message: 'Post deleted' });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// ============================================================
// DEFAULT ROUTE
// ============================================================
app.get('/', (req, res) => {
    res.json({
        name: 'FF WorldCup Backend',
        version: '1.0.0',
        status: 'running',
        endpoints: [
            '/api/health',
            '/api/users',
            '/api/online-users',
            '/api/payments',
            '/api/payments/update',
            '/api/payments/:paymentId',
            '/api/passkey/generate',
            '/api/passkey/validate',
            '/api/stream/status',
            '/api/stream/update',
            '/api/timer/status',
            '/api/timer/update',
            '/api/posts',
            '/api/posts/create',
            '/api/posts/:postId'
        ]
    });
});

// ============================================================
// START SERVER
// ============================================================
app.listen(PORT, '0.0.0.0', () => {
    console.log(`🚀 FF WorldCup Backend running on port ${PORT}`);
    console.log(`📡 Health check: http://localhost:${PORT}/api/health`);
});

// ============================================================
// GRACEFUL SHUTDOWN
// ============================================================
process.on('SIGTERM', () => {
    console.log('🛑 SIGTERM received, shutting down gracefully...');
    if (nms) {
        nms.stop();
    }
    process.exit(0);
});

process.on('SIGINT', () => {
    console.log('🛑 SIGINT received, shutting down gracefully...');
    if (nms) {
        nms.stop();
    }
    process.exit(0);
});