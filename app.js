// server.js
require('dotenv').config();
const express = require('express');
const path = require('path');
const rateLimit = require('express-rate-limit');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const fs = require('fs');
const { v4: uuidv4 } = require('uuid');
const session = require('express-session');
const MemoryStore = require('memorystore')(session);

console.log('MemoryStore loaded:', typeof MemoryStore);

const { body, validationResult } = require('express-validator');

// Configuration
const config = {
  PORT: process.env.PORT || 3000,
  GEMINI_API_KEY: process.env.GEMINI_API_KEY, // Removed hardcoded key - now only from .env
  SESSION_SECRET: process.env.SESSION_SECRET || uuidv4(),
  RATE_LIMIT_WINDOW: 15 * 60 * 1000,
  RATE_LIMIT_MAX: 100,
  MAX_SESSION_AGE: 24 * 60 * 60 * 1000,
  LOG_FILE: 'chatbot.log',
  CORS_ORIGIN: process.env.ALLOWED_ORIGINS ? process.env.ALLOWED_ORIGINS.split(',') : ['http://localhost:3000'],
  GEMINI_API_URL: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent',
  MAX_MESSAGE_LENGTH: 2000,
  HISTORY_LIMIT: 20
};

// Initialize Express
const app = express();
const logStream = fs.createWriteStream(path.join(__dirname, config.LOG_FILE), { flags: 'a' });

// Enhanced Security Middleware
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", "cdnjs.cloudflare.com", "cdn.jsdelivr.net"],
      styleSrc: ["'self'", "'unsafe-inline'", "cdnjs.cloudflare.com"],
      imgSrc: ["'self'", "data:"]
    }
  }
}));

app.use(cors({
  origin: config.CORS_ORIGIN,
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Conversation-ID'],
  exposedHeaders: ['X-Conversation-ID']
}));

app.use(express.json({ limit: '50kb' }));
app.use(express.urlencoded({ extended: true, limit: '50kb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Session Management
app.use(session({
  secret: config.SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  store: new MemoryStore({ checkPeriod: config.MAX_SESSION_AGE }),
  cookie: {
    maxAge: config.MAX_SESSION_AGE,
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax'
  }
}));

// Logging
app.use(morgan('combined', { stream: logStream }));

// Domain Validation Middleware
const validateOrigin = (req, res, next) => {
  const origin = req.get('Origin');
  const referer = req.get('Referer');
  
  // Allow requests without Origin (like direct server requests)
  if (!origin && !referer) {
    return next();
  }
  
  // Check if origin is in allowed list
  const allowedOrigins = config.CORS_ORIGIN;
  const requestOrigin = origin || (referer ? new URL(referer).origin : null);
  
  if (requestOrigin && allowedOrigins.includes(requestOrigin)) {
    return next();
  }
  
  // Block unauthorized requests
  return res.status(403).json({ 
    error: 'Access denied',
    message: 'This chatbot is restricted to specific websites only'
  });
};

// Rate Limiting
const limiter = rateLimit({
  windowMs: config.RATE_LIMIT_WINDOW,
  max: config.RATE_LIMIT_MAX,
  message: { error: 'Too many requests, please try again later.' },
  headers: true
});

app.use('/api/', limiter);
app.use('/api/', validateOrigin);

// Session Initialization Middleware
app.use((req, res, next) => {
  if (!req.session.conversationId) {
    req.session.conversationId = uuidv4();
    req.session.conversationHistory = [];
    req.session.userPreferences = {
      responseLength: 'medium',
      formality: 'neutral',
      tone: 'friendly',
      creativity: 0.5
    };
  }
  next();
});

// Utility Functions
const utils = {
  sanitizeInput: (input) => {
    if (!input || typeof input !== 'string') return '';
    return input.trim().replace(/[<>"'`]/g, '').substring(0, config.MAX_MESSAGE_LENGTH);
  },

  // Levenshtein distance for fuzzy matching
  levenshteinDistance: (str1, str2) => {
    const len1 = str1.length;
    const len2 = str2.length;
    const matrix = Array(len1 + 1).fill(null).map(() => Array(len2 + 1).fill(0));

    for (let i = 0; i <= len1; i++) matrix[i][0] = i;
    for (let j = 0; j <= len2; j++) matrix[0][j] = j;

    for (let i = 1; i <= len1; i++) {
      for (let j = 1; j <= len2; j++) {
        const cost = str1[i - 1] === str2[j - 1] ? 0 : 1;
        matrix[i][j] = Math.min(
          matrix[i - 1][j] + 1,
          matrix[i][j - 1] + 1,
          matrix[i - 1][j - 1] + cost
        );
      }
    }
    return matrix[len1][len2];
  },

  // Fuzzy match function - returns true if strings are similar enough
  fuzzyMatch: (input, target, threshold = 0.65) => {
    input = input.toLowerCase();
    target = target.toLowerCase();
    
    if (input.includes(target) || target.includes(input)) return true;
    
    const distance = utils.levenshteinDistance(input, target);
    const maxLen = Math.max(input.length, target.length);
    const similarity = 1 - (distance / maxLen);
    
    return similarity >= threshold;
  },

  // Check if message matches any trigger with fuzzy matching
  matchesTriggers: (msg, triggers, threshold = 0.65) => {
    msg = msg.toLowerCase().trim();
    
    // First try exact substring match
    if (triggers.some(trigger => msg.includes(trigger.toLowerCase()))) {
      return true;
    }
    
    // Then try fuzzy matching for individual words
    const msgWords = msg.split(/\s+/);
    for (const trigger of triggers) {
      const triggerWords = trigger.toLowerCase().split(/\s+/);
      
      // For single-word triggers, check direct fuzzy match
      if (triggerWords.length === 1) {
        if (msgWords.some(msgWord => utils.fuzzyMatch(msgWord, triggerWords[0], threshold))) {
          return true;
        }
      } else {
        // For multi-word triggers, check if all trigger words have fuzzy matches
        const allWordsMatch = triggerWords.every(triggerWord => 
          msgWords.some(msgWord => utils.fuzzyMatch(msgWord, triggerWord, threshold))
        );
        
        if (allWordsMatch) return true;
      }
    }
    
    return false;
  },

  // Rule-based bot response function with fuzzy matching
  botResponse: (message) => {
    const msg = message.toLowerCase().trim();
    
    // Greeting responses
    const greetingTriggers = ["hi", "hello", "hey", "hlo", "hii", "hy", "hloo", "good morning", "good afternoon", "good evening", "greetings", "welcome", "der"];
    if (utils.matchesTriggers(msg, greetingTriggers)) {
      return "👋 Hi! Welcome to Zero7 Technologies. Are you here as a Job Seeker, Employer, or just exploring our services?";
    }
    
    // Job Seeker responses
    const jobSeekerTriggers = ["job seeker", "job seeker", "looking for job", "job search", "candidate", "find job"];
    if (utils.matchesTriggers(msg, jobSeekerTriggers)) {
      return "Great! I can help with your job search. You can ask about current openings, how to apply, or resume support.";
    }
    
    // Employer responses
    const employerTriggers = ["employer", "hiring", "recruiting", "looking for candidates", "recruit"];
    if (utils.matchesTriggers(msg, employerTriggers)) {
      return "Excellent! We can help you find the best talent. website: https://zero7technologies.com/bench-list";
    }
    
    // Job openings
    const jobOpeningsTriggers = ["job openings", "current openings", "open positions", "vacancy", "job opportunities", "available jobs", "job roles", "hiring now", "job listings", "job vacancies", "job positions", "jobs", "openings", "vacancies"];
    if (utils.matchesTriggers(msg, jobOpeningsTriggers)) {
      return "We have opportunities in IT, Non-IT, Contract, and Permanent roles. For a detailed list of current openings, please visit our website: https://zero7technologies.com/current-hirings";
    }
    
    // How to apply
    const applyTriggers = ["how can i apply", "application process", "apply for job", "job application", "submit resume", "send cv", "application"];
    if (utils.matchesTriggers(msg, applyTriggers)) {
      return "You can view all our open positions and apply directly through our website: https://zero7technologies.com/bench-list. Our recruiters will review your application and reach out if there's a match.";
    }
    
    // Services
    const servicesTriggers = ["service", "offer", "what do you do", "services", "what services", "services you offer","it training"];
    if (utils.matchesTriggers(msg, servicesTriggers)) {
      return "💼 We offer a range of Training IT and Non-IT, Digital courses, Resume writing, Payroll services, Resume marketing, College connect, including custom software and staffing. For a complete overview, please visit our website: https://zero7technologies.com/services/it-training";
    }
    
    // digital courses
    const digitalcourses = ["digital courses", "digitalcourses", "courses"];
    if (utils.matchesTriggers(msg, digitalcourses)) {
      return "💼 You can view all our digital courses details through our website: https://zero7technologies.com/digital-courses";
    }
    
    // resume writing
    const resumewriting = ["resume writing", "resume writing"];
    if (utils.matchesTriggers(msg, resumewriting)) {
      return "💼 You can view all our resume writing details through our website: https://zero7technologies.com/services/resume-writing";
    }
    
    // payroll services
    const payroll = ["payroll services", "payroll services", "payroll"];
    if (utils.matchesTriggers(msg, payroll)) {
      return "💼 You can view all our payroll services details through our website: https://zero7technologies.com/services/payroll-services";
    }
    
    // resume marketing
    const resumemarketing = ["resume marketing", "resume marketing", "resume"];
    if (utils.matchesTriggers(msg, resumemarketing)) {
      return "💼 You can view all our resume marketing details through our website: https://zero7technologies.com/services/resume-marketing";
    }
    
    // college connect
    const collegeconnect = ["college connect", "college connect", "college"];
    if (utils.matchesTriggers(msg, collegeconnect)) {
      return "💼 You can view all our college connect details through our website: https://zero7technologies.com/services/college-connect";
    }

    // bench list
    const benchlist = ["bench list", "bench list", "bench"];
    if (utils.matchesTriggers(msg, benchlist)) {
      return "💼 You can view all our bench list details through our website: https://zero7technologies.com/bench-list";
    }
    // new batches
    const newbatches = ["new batches", "new batches", "new"];
    if (utils.matchesTriggers(msg, newbatches)) {
      return "💼 You can view all our new batches details through our website: https://zero7technologies.com/new-batches";
    }
    // current hirings
    const currenthirings = ["current hirings", "current hirings", "current"];
    if (utils.matchesTriggers(msg, currenthirings)) {
      return "💼 You can view all our current hirings details through our website: https://zero7technologies.com/current-hirings";
    }
    
    
    // custom software
    const customsoftware = ["custom software", "custom software", "custom"];
    if (utils.matchesTriggers(msg, customsoftware)) {
      return "💼 You can view all our custom software details through our website: https://zero7technologies.com/services/custom-software";
    }
    
    // staffing
    const staffing = ["staffing", "staffing", "staff"];
    if (utils.matchesTriggers(msg, staffing)) {
      return "💼 You can view all our staffing details through our website: https://zero7technologies.com/services/staffing";
    }
    
    // Contact info
    const contactTriggers = ["contact", "reach out", "get in touch", "contact info", "contact us", "phone", "email","address","location","address","location"];
    if (utils.matchesTriggers(msg, contactTriggers)) {
      return "📩 You can reach us via our website: https://zero7technologies.com/contact, or through:\n📧 info@zero7technologies.com\n📞 6304244117 / 89198 01095";
    }
    
    // Simple math calculations
    const mathMatch = msg.match(/^\s*what is (-?\d+)\s*([+\-*/%])\s*(-?\d+)/);
    if (mathMatch) {
      const a = parseInt(mathMatch[1]);
      const op = mathMatch[2];
      const b = parseInt(mathMatch[3]);
      try {
        let result;
        switch(op) {
          case '+': result = a + b; break;
          case '-': result = a - b; break;
          case '*': result = a * b; break;
          case '/': result = b !== 0 ? a / b : 'Cannot divide by zero'; break;
          case '%': result = a % b; break;
          default: result = 'Invalid operation';
        }
        return result.toString();
      } catch (error) {
        return "Sorry, I couldn't calculate that.";
      }
    }
    
    // Fallback response
    return "🤔 I'm not sure I can answer that. You can ask me about our services, company info, or career opportunities.";
  }
};

// API Endpoints
app.post('/api/chat', [
  body('message').isString().trim().notEmpty().withMessage('Message cannot be empty')
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ errors: errors.array() });
  }

  try {
    const userMessage = utils.sanitizeInput(req.body.message);
    
    // Use rule-based response system with fuzzy matching
    const aiResponse = utils.botResponse(userMessage);

    // Update conversation history
    req.session.conversationHistory.push(
      { role: 'user', content: userMessage },
      { role: 'assistant', content: aiResponse }
    );

    // Limit history size
    if (req.session.conversationHistory.length > config.HISTORY_LIMIT) {
      req.session.conversationHistory = req.session.conversationHistory.slice(-config.HISTORY_LIMIT);
    }
    
    res.json({ 
      response: aiResponse, 
      conversationId: req.session.conversationId
    });

  } catch (error) {
    console.error('Chat error:', error);
    res.status(500).json({ 
      error: 'An error occurred while processing your request.',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
});

app.post('/api/preferences', [
  body().custom(body => {
    const validValues = {
      responseLength: ['short', 'medium', 'long'],
      formality: ['casual', 'neutral', 'formal'],
      tone: ['friendly', 'professional', 'humorous'],
      creativity: (val) => !isNaN(val) && val >= 0 && val <= 1
    };

    const errors = [];
    Object.entries(body).forEach(([key, value]) => {
      if (validValues[key]) {
        if (key === 'creativity') {
          if (!validValues.creativity(value)) {
            errors.push(`Invalid ${key} value`);
          }
        } else if (!validValues[key].includes(value)) {
          errors.push(`Invalid ${key} value`);
        }
      }
    });

    if (errors.length) throw new Error(errors.join(', '));
    return true;
  })
], (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ errors: errors.array() });
  }

  try {
    Object.entries(req.body).forEach(([key, value]) => {
      if (req.session.userPreferences[key] !== undefined) {
        req.session.userPreferences[key] = key === 'creativity' ? parseFloat(value) : value;
      }
    });

    res.json({ 
      success: true, 
      preferences: req.session.userPreferences 
    });
  } catch (error) {
    res.status(400).json({ 
      error: 'Invalid preferences data',
      details: error.message
    });
  }
});

app.post('/api/reset', (req, res) => {
  req.session.destroy((err) => {
    if (err) {
      console.error('Session destruction error:', err);
      return res.status(500).json({ 
        error: 'Failed to reset conversation',
        details: process.env.NODE_ENV === 'development' ? err.message : undefined
      });
    }
    res.clearCookie('connect.sid');
    res.json({ 
      success: true, 
      message: 'Conversation reset successfully' 
    });
  });
});

app.get('/api/health', (req, res) => {
  res.json({ 
    status: 'healthy', 
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
    version: '1.0.0'
  });
});

// Serve frontend
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Error Handling Middleware
app.use((err, req, res, next) => {
  console.error('Unhandled error:', err);
  res.status(500).json({ 
    error: 'Internal server error',
    details: process.env.NODE_ENV === 'development' ? err.message : undefined
  });
});

// Start Server
const server = app.listen(config.PORT, () => {
  console.log(`🚀 Server running on http://localhost:${config.PORT}`);
  console.log(`🤖 Zero7 Technologies Rule-Based Chatbot Active`);
  if (!config.GEMINI_API_KEY) {
    console.warn('⚠️  WARNING: GEMINI_API_KEY not found in .env file');
  }
});

// Graceful Shutdown
process.on('SIGTERM', () => {
  console.log('SIGTERM received. Shutting down gracefully...');
  server.close(() => {
    console.log('Server closed');
    process.exit(0);
  });
});

process.on('SIGINT', () => {
  console.log('SIGINT received. Shutting down gracefully...');
  server.close(() => {
    console.log('Server closed');
    process.exit(0);
  });
});