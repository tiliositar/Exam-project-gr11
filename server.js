/**
 * Bugema University Alumni Portal — Backend Server
 * Express + Socket.IO + Flutterwave + SQLite
 */
require('dotenv').config();

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');
const Flutterwave = require('flutterwave-node-v3');
const db = require('./database');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

// ── Flutterwave Setup ──────────────────────────────────────────────
const flw = new Flutterwave(
  process.env.FLW_PUBLIC_KEY,
  process.env.FLW_SECRET_KEY
);

// ── Middleware ──────────────────────────────────────────────────────
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Serve static files (HTML, CSS, JS, images)
app.use(express.static(path.join(__dirname)));

// ── Track online users for chat ────────────────────────────────────
const onlineUsers = new Map(); // socketId -> { id, name, role }

// =====================================================================
//  AUTH API
// =====================================================================

app.post('/api/auth/register', async (req, res) => {
  try {
    const { name, email, password, role } = req.body;

    if (!name || !email || !password || !role) {
      return res.status(400).json({ error: 'All fields are required' });
    }
    if (!['alumni', 'student'].includes(role)) {
      return res.status(400).json({ error: 'Role must be alumni or student' });
    }

    // Check existing
    const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
    if (existing) {
      return res.status(409).json({ error: 'Email already registered' });
    }

    const hash = await bcrypt.hash(password, 10);
    const stmt = db.prepare(
      'INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, ?)'
    );
    const result = stmt.run(name, email, hash, role);

    res.status(201).json({
      message: 'Registration successful',
      user: { id: result.lastInsertRowid, name, email, role }
    });
  } catch (err) {
    console.error('Register error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password required' });
    }

    const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    if (!user) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    const valid = await bcrypt.compare(password, user.password_hash);
    if (!valid) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    res.json({
      message: 'Login successful',
      user: { id: user.id, name: user.name, email: user.email, role: user.role }
    });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// =====================================================================
//  DONATIONS API
// =====================================================================

// Initiate a donation — create a record and return tx_ref for Flutterwave
app.post('/api/donations/initiate', (req, res) => {
  try {
    const { donor_name, email, amount, currency, purpose, category, payment_method } = req.body;

    if (!donor_name || !email || !amount) {
      return res.status(400).json({ error: 'Name, email, and amount are required' });
    }

    const tx_ref = 'BU-' + uuidv4();

    const stmt = db.prepare(`
      INSERT INTO donations (donor_name, email, amount, currency, purpose, category, payment_method, tx_ref, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')
    `);
    stmt.run(
      donor_name,
      email,
      parseFloat(amount),
      currency || 'UGX',
      purpose || 'General Fund',
      category || 'fundraising',
      payment_method || 'card',
      tx_ref
    );

    res.json({ tx_ref, message: 'Donation initiated' });
  } catch (err) {
    console.error('Donation initiate error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// Verify donation after Flutterwave callback
app.post('/api/donations/verify', async (req, res) => {
  try {
    const { transaction_id, tx_ref } = req.body;

    if (!transaction_id) {
      return res.status(400).json({ error: 'Transaction ID required' });
    }

    // Verify with Flutterwave
    const response = await flw.Transaction.verify({ id: transaction_id });

    if (
      response.data &&
      response.data.status === 'successful' &&
      response.data.tx_ref === tx_ref
    ) {
      // Update donation status in database
      db.prepare(`
        UPDATE donations SET status = 'completed', flw_ref = ?, flw_tx_id = ?
        WHERE tx_ref = ?
      `).run(response.data.flw_ref, response.data.id, tx_ref);

      const donation = db.prepare('SELECT * FROM donations WHERE tx_ref = ?').get(tx_ref);

      // Broadcast to all connected clients via Socket.IO
      io.emit('new-donation', {
        donor_name: donation.donor_name,
        amount: donation.amount,
        currency: donation.currency,
        purpose: donation.purpose,
        category: donation.category,
        created_at: donation.created_at
      });

      return res.json({ status: 'success', message: 'Donation verified and recorded' });
    } else {
      // Update as failed
      db.prepare("UPDATE donations SET status = 'failed' WHERE tx_ref = ?").run(tx_ref);
      return res.status(400).json({ status: 'failed', message: 'Payment verification failed' });
    }
  } catch (err) {
    console.error('Donation verify error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// Flutterwave Webhook — receives payment notifications
app.post('/api/donations/webhook', (req, res) => {
  try {
    const payload = req.body;

    // Verify webhook hash (in production, verify the secret hash header)
    if (payload.event === 'charge.completed' && payload.data) {
      const txRef = payload.data.tx_ref;
      const status = payload.data.status === 'successful' ? 'completed' : 'failed';

      db.prepare(`
        UPDATE donations SET status = ?, flw_ref = ?, flw_tx_id = ?
        WHERE tx_ref = ?
      `).run(status, payload.data.flw_ref, payload.data.id, txRef);

      if (status === 'completed') {
        const donation = db.prepare('SELECT * FROM donations WHERE tx_ref = ?').get(txRef);
        if (donation) {
          io.emit('new-donation', {
            donor_name: donation.donor_name,
            amount: donation.amount,
            currency: donation.currency,
            purpose: donation.purpose,
            category: donation.category,
            created_at: donation.created_at
          });
        }
      }
    }

    res.sendStatus(200);
  } catch (err) {
    console.error('Webhook error:', err);
    res.sendStatus(200); // Always respond 200 to webhooks
  }
});

// Get recent donations (live feed)
app.get('/api/donations/live', (req, res) => {
  const donations = db.prepare(`
    SELECT donor_name, amount, currency, purpose, category, created_at
    FROM donations
    WHERE status = 'completed'
    ORDER BY created_at DESC
    LIMIT 20
  `).all();

  const stats = db.prepare(`
    SELECT
      COUNT(*) as total_count,
      COALESCE(SUM(amount), 0) as total_amount
    FROM donations
    WHERE status = 'completed'
  `).get();

  res.json({ donations, stats });
});

// =====================================================================
//  JOBS API
// =====================================================================

app.get('/api/jobs', (req, res) => {
  const jobs = db.prepare(`
    SELECT * FROM jobs ORDER BY created_at DESC LIMIT 50
  `).all();
  res.json(jobs);
});

app.post('/api/jobs', (req, res) => {
  try {
    const { user_id, poster_name, title, company, location, type, description, requirements, salary_range } = req.body;

    if (!title || !company || !description) {
      return res.status(400).json({ error: 'Title, company, and description are required' });
    }

    const stmt = db.prepare(`
      INSERT INTO jobs (posted_by, poster_name, title, company, location, type, description, requirements, salary_range)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const result = stmt.run(
      user_id || 0,
      poster_name || 'Anonymous Alumni',
      title, company,
      location || 'Uganda',
      type || 'Full-time',
      description,
      requirements || '',
      salary_range || 'Negotiable'
    );

    const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(result.lastInsertRowid);

    // Broadcast new job to all connected clients
    io.emit('new-job', job);

    res.status(201).json(job);
  } catch (err) {
    console.error('Post job error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// =====================================================================
//  INTERNSHIPS API
// =====================================================================

app.get('/api/internships', (req, res) => {
  const internships = db.prepare(`
    SELECT * FROM internships ORDER BY created_at DESC LIMIT 50
  `).all();
  res.json(internships);
});

app.post('/api/internships', (req, res) => {
  try {
    const { user_id, poster_name, title, company, location, duration, description, requirements } = req.body;

    if (!title || !company || !description) {
      return res.status(400).json({ error: 'Title, company, and description are required' });
    }

    const stmt = db.prepare(`
      INSERT INTO internships (posted_by, poster_name, title, company, location, duration, description, requirements)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const result = stmt.run(
      user_id || 0,
      poster_name || 'Anonymous Alumni',
      title, company,
      location || 'Uganda',
      duration || '3 months',
      description,
      requirements || ''
    );

    const internship = db.prepare('SELECT * FROM internships WHERE id = ?').get(result.lastInsertRowid);

    // Broadcast new internship to all connected clients
    io.emit('new-internship', internship);

    res.status(201).json(internship);
  } catch (err) {
    console.error('Post internship error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// =====================================================================
//  CHAT API
// =====================================================================

app.get('/api/chat/messages', (req, res) => {
  const messages = db.prepare(`
    SELECT * FROM chat_messages ORDER BY created_at DESC LIMIT 100
  `).all();
  res.json(messages.reverse()); // Return oldest first
});

// =====================================================================
//  SOCKET.IO — Real-Time Events
// =====================================================================

io.on('connection', (socket) => {
  console.log(`⚡ Client connected: ${socket.id}`);

  // User joins chat
  socket.on('user-join', (userData) => {
    onlineUsers.set(socket.id, {
      id: userData.id,
      name: userData.name,
      role: userData.role
    });
    io.emit('online-users', Array.from(onlineUsers.values()));
    io.emit('user-joined', { name: userData.name, role: userData.role });
  });

  // Chat message
  socket.on('chat-message', (data) => {
    const { sender_id, sender_name, sender_role, message } = data;

    if (!message || !message.trim()) return;

    // Save to database
    const stmt = db.prepare(`
      INSERT INTO chat_messages (sender_id, sender_name, sender_role, message)
      VALUES (?, ?, ?, ?)
    `);
    const result = stmt.run(sender_id, sender_name, sender_role, message.trim());
    const saved = db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(result.lastInsertRowid);

    // Broadcast to all clients
    io.emit('chat-message', saved);
  });

  // Typing indicator
  socket.on('typing', (data) => {
    socket.broadcast.emit('user-typing', { name: data.name, role: data.role });
  });

  socket.on('stop-typing', () => {
    socket.broadcast.emit('user-stop-typing');
  });

  // Disconnect
  socket.on('disconnect', () => {
    const user = onlineUsers.get(socket.id);
    onlineUsers.delete(socket.id);
    io.emit('online-users', Array.from(onlineUsers.values()));
    if (user) {
      io.emit('user-left', { name: user.name });
    }
    console.log(`✖ Client disconnected: ${socket.id}`);
  });
});

// =====================================================================
//  ADMIN / FEEDBACK / APPLICATIONS API
// =====================================================================

app.post('/api/feedback', (req, res) => {
  try {
    const { rating, label, comment } = req.body;
    if (!rating) return res.status(400).json({ error: 'Rating is required' });

    const stmt = db.prepare('INSERT INTO feedback (rating, label, comment) VALUES (?, ?, ?)');
    stmt.run(rating, label, comment || '');
    
    res.status(201).json({ message: 'Feedback saved' });
  } catch (err) {
    console.error('Feedback error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/applications', (req, res) => {
  try {
    const { form_type, data_json } = req.body;
    if (!form_type || !data_json) return res.status(400).json({ error: 'Form type and data are required' });

    const stmt = db.prepare('INSERT INTO applications (form_type, data_json) VALUES (?, ?)');
    stmt.run(form_type, typeof data_json === 'string' ? data_json : JSON.stringify(data_json));
    
    res.status(201).json({ message: 'Application saved' });
  } catch (err) {
    console.error('Application error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// Admin authentication middleware
const adminAuth = (req, res, next) => {
  const userId = req.headers['user-id'];
  if (!userId) return res.status(401).json({ error: 'Unauthorized' });
  const user = db.prepare('SELECT role FROM users WHERE id = ?').get(userId);
  if (!user || user.role !== 'admin') return res.status(403).json({ error: 'Forbidden' });
  next();
};

app.get('/api/admin/data', adminAuth, (req, res) => {
  try {
    const stats = {
      donationsTotal: db.prepare("SELECT SUM(amount) as sum FROM donations WHERE status = 'completed'").get().sum || 0,
      feedbackCount: db.prepare("SELECT COUNT(*) as count FROM feedback").get().count || 0,
      applicationsCount: db.prepare("SELECT COUNT(*) as count FROM applications").get().count || 0
    };

    const feedback = db.prepare("SELECT * FROM feedback ORDER BY created_at DESC LIMIT 50").all();
    const applications = db.prepare("SELECT * FROM applications ORDER BY created_at DESC LIMIT 50").all();
    const donations = db.prepare("SELECT donor_name, amount, currency, purpose, created_at FROM donations WHERE status = 'completed' ORDER BY created_at DESC LIMIT 50").all();

    res.json({ stats, feedback, applications, donations });
  } catch (err) {
    console.error('Admin data error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// =====================================================================
//  START SERVER
// =====================================================================

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log('');
  console.log('  ╔══════════════════════════════════════════════════╗');
  console.log('  ║   🎓 Bugema University Alumni Portal            ║');
  console.log(`  ║   🌐 Server running at http://localhost:${PORT}    ║`);
  console.log('  ║   📡 Socket.IO ready for real-time updates      ║');
  console.log('  ║   💳 Flutterwave payment integration active     ║');
  console.log('  ╚══════════════════════════════════════════════════╝');
  console.log('');
});
