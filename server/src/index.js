const fs = require('fs');
const path = require('path');
const express = require('express');
const mysql = require('mysql2/promise');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const cors = require('cors');
const multer = require('multer');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const PORT = process.env.PORT || 3000;
const DB_HOST = process.env.DB_HOST || 'localhost';
const DB_PORT = parseInt(process.env.DB_PORT || '3306', 10);
const DB_USER = process.env.DB_USER || 'root';
const DB_PASSWORD = process.env.DB_PASSWORD || '';
const DB_NAME = process.env.DB_NAME || 'quyuan_planet';
const JWT_SECRET = process.env.JWT_SECRET || 'default_secret_key';
const AUTO_INIT = (process.env.AUTO_INIT || 'true') === 'true';
const AUTO_SEED = (process.env.AUTO_SEED || 'false') === 'true';
const BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`;

let pool = null;

async function initDatabase() {
  try {
    // 1) 以管理连接创建数据库
    const adminConn = await mysql.createConnection({
      host: DB_HOST,
      port: DB_PORT,
      user: DB_USER,
      password: DB_PASSWORD,
      multipleStatements: true,
    });
    await adminConn.query(`CREATE DATABASE IF NOT EXISTS \`${DB_NAME}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;`);
    await adminConn.end();

    // 2) 创建Pool并执行schema
    pool = mysql.createPool({
      host: DB_HOST,
      port: DB_PORT,
      user: DB_USER,
      password: DB_PASSWORD,
      database: DB_NAME,
      waitForConnections: true,
      connectionLimit: 10,
      queueLimit: 0,
      multipleStatements: true,
    });

    // 读取并分割schema.sql，分别执行表结构和触发器
    const schemaSql = fs.readFileSync(path.resolve(__dirname, '../../db/schema.sql'), 'utf8');
    
    // 分割SQL语句，分别处理表结构和触发器
    const sqlParts = schemaSql.split('-- 创建触发器来自动更新活动参与人数');
    
    // 执行表结构部分
    if (sqlParts[0]) {
      await pool.query(sqlParts[0]);
    }
    
    // 如果有触发器部分，单独处理
    if (sqlParts[1]) {
      const triggerSql = sqlParts[1]
        .replace(/DELIMITER \$\$/g, '')
        .replace(/DELIMITER ;/g, '')
        .replace(/\$\$/g, ';');
      
      // 分割每个触发器并单独执行，使用DROP IF EXISTS避免重复创建
      const triggers = triggerSql.split(/CREATE TRIGGER/).filter(t => t.trim());
      for (const trigger of triggers) {
        if (trigger.trim()) {
          const triggerName = trigger.trim().split(/\s+/)[0];
          try {
            await pool.query(`DROP TRIGGER IF EXISTS ${triggerName}`);
            await pool.query('CREATE TRIGGER' + trigger);
          } catch (triggerErr) {
            console.log(`[DB] 触发器 ${triggerName} 创建跳过:`, triggerErr.message);
          }
        }
      }
    }

    if (AUTO_SEED) {
      const seedSql = fs.readFileSync(path.resolve(__dirname, '../../db/seed.sql'), 'utf8');
      await pool.query(seedSql);
    }

    console.log('[DB] 初始化完成');
  } catch (err) {
    console.error('[DB] 初始化失败:', err.message);
    // 保持服务可启动，接口返回503
    pool = null;
  }
}

const app = express();
app.use(cors());
app.use(express.json());

// 创建uploads目录
const uploadsDir = path.join(__dirname, '../uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

// 配置multer用于文件上传
const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    cb(null, uploadsDir);
  },
  filename: function (req, file, cb) {
    // 生成唯一文件名：时间戳 + 随机数 + 原始扩展名
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    cb(null, 'avatar-' + uniqueSuffix + path.extname(file.originalname));
  }
});

const upload = multer({
  storage: storage,
  limits: {
    fileSize: 5 * 1024 * 1024 // 5MB限制
  },
  fileFilter: function (req, file, cb) {
    // 只允许图片文件
    if (file.mimetype.startsWith('image/')) {
      cb(null, true);
    } else {
      cb(new Error('只允许上传图片文件'));
    }
  }
});

// 配置活动图片上传（支持多张图片）
const activityImageStorage = multer.diskStorage({
  destination: function (req, file, cb) {
    cb(null, uploadsDir);
  },
  filename: function (req, file, cb) {
    // 生成唯一文件名：时间戳 + 随机数 + 原始扩展名
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    cb(null, 'activity-' + uniqueSuffix + path.extname(file.originalname));
  }
});

const uploadActivityImages = multer({
  storage: activityImageStorage,
  limits: {
    fileSize: 10 * 1024 * 1024, // 10MB限制
    files: 10 // 最多10张图片
  },
  fileFilter: function (req, file, cb) {
    // 只允许图片文件
    if (file.mimetype.startsWith('image/')) {
      cb(null, true);
    } else {
      cb(new Error('只允许上传图片文件'));
    }
  }
});

// 静态文件服务 - 提供上传的头像访问
app.use('/uploads', express.static(uploadsDir));

// 健康检查
app.get('/api/health', (req, res) => {
  res.json({ ok: true, db: !!pool });
});

// 用户注册
app.post('/api/auth/register', async (req, res) => {
  if (!requireDB(res)) return;
  
  const { username, email, password, nickname } = req.body;
  
  // 基本验证
  if (!username || !email || !password) {
    return res.status(400).json({ error: '用户名、邮箱和密码不能为空' });
  }
  
  if (password.length < 6) {
    return res.status(400).json({ error: '密码长度至少6位' });
  }
  
  try {
    // 检查用户名和邮箱是否已存在
    const [existingUsers] = await pool.query(
      'SELECT id FROM users WHERE username = ? OR email = ?',
      [username, email]
    );
    
    if (existingUsers.length > 0) {
      return res.status(409).json({ error: '用户名或邮箱已存在' });
    }
    
    // 加密密码
    const saltRounds = 10;
    const passwordHash = await bcrypt.hash(password, saltRounds);
    
    // 插入新用户
    const [result] = await pool.query(
      'INSERT INTO users (username, email, password_hash, nickname) VALUES (?, ?, ?, ?)',
      [username, email, passwordHash, nickname || username]
    );
    
    const userId = result.insertId;
    
    // 生成JWT token
    const token = jwt.sign(
      { userId, username, email },
      JWT_SECRET,
      { expiresIn: '7d' }
    );
    
    // 存储会话
    const tokenHash = await bcrypt.hash(token, 5);
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7天后过期
    
    await pool.query(
      'INSERT INTO user_sessions (user_id, token_hash, expires_at) VALUES (?, ?, ?)',
      [userId, tokenHash, expiresAt]
    );
    
    res.status(201).json({
      success: true,
      message: '注册成功',
      token,
      user: {
        id: userId,
        username,
        email,
        nickname: nickname || username
      }
    });
    
  } catch (err) {
    console.error('注册错误:', err);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 用户注册
app.post('/api/auth/register', async (req, res) => {
  if (!requireDB(res)) return;
  
  const { username, email, password, nickname } = req.body;
  
  // 基本验证
  if (!username || !email || !password || !nickname) {
    return res.status(400).json({ error: '所有字段都是必填的' });
  }
  
  // 用户名验证
  if (username.length < 3) {
    return res.status(400).json({ error: '用户名至少需要3个字符' });
  }
  
  if (!/^[a-zA-Z0-9_]+$/.test(username)) {
    return res.status(400).json({ error: '用户名只能包含字母、数字和下划线' });
  }
  
  // 邮箱验证
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailRegex.test(email)) {
    return res.status(400).json({ error: '请输入有效的邮箱地址' });
  }
  
  // 密码验证
  if (password.length < 6) {
    return res.status(400).json({ error: '密码至少需要6个字符' });
  }
  
  // 昵称验证
  if (nickname.length < 2) {
    return res.status(400).json({ error: '昵称至少需要2个字符' });
  }
  
  try {
    // 检查用户名是否已存在
    const [existingUsers] = await pool.query(
      'SELECT id FROM users WHERE username = ? OR email = ?',
      [username, email]
    );
    
    if (existingUsers.length > 0) {
      return res.status(409).json({ error: '用户名或邮箱已存在' });
    }
    
    // 加密密码
    const saltRounds = 10;
    const passwordHash = await bcrypt.hash(password, saltRounds);
    
    // 插入新用户
    const [result] = await pool.query(
      'INSERT INTO users (username, email, password_hash, nickname, points, grade, is_active, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)',
      [username, email, passwordHash, nickname, 0, 1, true]
    );
    
    const userId = result.insertId;
    
    res.status(201).json({
      success: true,
      message: '注册成功',
      user: {
        id: userId,
        username,
        email,
        nickname,
        points: 0,
        grade: 1
      }
    });
    
  } catch (err) {
    console.error('注册错误:', err);
    
    // 检查是否是重复键错误
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: '用户名或邮箱已存在' });
    }
    
    res.status(500).json({ error: '服务器错误' });
  }
});

// 用户登录
app.post('/api/auth/login', async (req, res) => {
  if (!requireDB(res)) return;
  
  const { username, password } = req.body;
  
  // 基本验证
  if (!username || !password) {
    return res.status(400).json({ error: '用户名和密码不能为空' });
  }
  
  try {
    // 查找用户（支持用户名或邮箱登录）
    const [users] = await pool.query(
      'SELECT id, username, email, password_hash, nickname, avatar_url, location, grade, points, role, is_active FROM users WHERE username = ? OR email = ?',
      [username, username]
    );
    
    if (users.length === 0) {
      return res.status(401).json({ error: '用户名或密码错误' });
    }
    
    const user = users[0];
    
    // 检查账户是否激活
    if (!user.is_active) {
      return res.status(401).json({ error: '账户已被禁用' });
    }
    
    // 验证密码
    const isPasswordValid = await bcrypt.compare(password, user.password_hash);
    if (!isPasswordValid) {
      return res.status(401).json({ error: '用户名或密码错误' });
    }
    
    // 生成JWT token
    const token = jwt.sign(
      { userId: user.id, username: user.username, email: user.email },
      JWT_SECRET,
      { expiresIn: '7d' }
    );
    
    // 存储会话
    const tokenHash = await bcrypt.hash(token, 5);
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7天后过期
    
    await pool.query(
      'INSERT INTO user_sessions (user_id, token_hash, expires_at) VALUES (?, ?, ?)',
      [user.id, tokenHash, expiresAt]
    );
    
    // 更新最后登录时间
    await pool.query(
      'UPDATE users SET last_login_at = CURRENT_TIMESTAMP WHERE id = ?',
      [user.id]
    );
    
    // 返回用户信息（不包含密码）
    const { password_hash, ...userInfo } = user;
    
    res.json({
      success: true,
      message: '登录成功',
      token,
      user: userInfo
    });
    
  } catch (err) {
    console.error('登录错误:', err);
    res.status(500).json({ error: '服务器错误' });
  }
});

// JWT验证中间件
function authenticateToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1]; // Bearer TOKEN
  
  if (!token) {
    return res.status(401).json({ error: '访问令牌缺失' });
  }
  
  jwt.verify(token, JWT_SECRET, async (err, decoded) => {
    if (err) {
      return res.status(403).json({ error: '访问令牌无效' });
    }
    
    // 检查会话是否存在且未过期
    try {
      const [sessions] = await pool.query(
        'SELECT id FROM user_sessions WHERE user_id = ? AND expires_at > NOW()',
        [decoded.userId]
      );
      
      if (sessions.length === 0) {
        return res.status(403).json({ error: '会话已过期' });
      }
      
      // 获取用户完整信息，包括角色
      const [users] = await pool.query(
        'SELECT id, username, email, role, is_active FROM users WHERE id = ?',
        [decoded.userId]
      );
      
      if (users.length === 0) {
        return res.status(403).json({ error: '用户不存在' });
      }
      
      req.user = {
        ...decoded,
        ...users[0]
      };
      next();
    } catch (dbErr) {
      console.error('会话验证错误:', dbErr);
      return res.status(500).json({ error: '服务器错误' });
    }
  });
}

// 管理员权限验证中间件
function authenticateAdmin(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({ error: '访问令牌缺失' });
  }

  jwt.verify(token, JWT_SECRET, async (err, user) => {
    if (err) {
      return res.status(403).json({ error: '访问令牌无效' });
    }
    
    try {
      // 查询用户角色和完整信息
      const [users] = await pool.query('SELECT id, username, email, role FROM users WHERE id = ?', [user.userId]);
      
      if (users.length === 0 || users[0].role !== 'admin') {
        return res.status(403).json({ error: '需要管理员权限' });
      }
      
      // 设置完整的用户信息
      req.user = {
        id: users[0].id,
        userId: users[0].id,
        username: users[0].username,
        email: users[0].email,
        role: users[0].role
      };
      next();
    } catch (error) {
      console.error('管理员权限验证错误:', error);
      return res.status(500).json({ error: '服务器错误' });
    }
  });
}

// 验证JWT token
app.get('/api/auth/verify', authenticateToken, (req, res) => {
  // 如果能到达这里，说明token验证通过
  res.json({
    success: true,
    message: 'Token有效',
    user: req.user
  });
});

// 获取用户信息
app.get('/api/auth/me', authenticateToken, async (req, res) => {
  if (!requireDB(res)) return;
  
  try {
    const [users] = await pool.query(
      'SELECT id, username, email, nickname, avatar_url, location, grade, points, created_at, last_login_at FROM users WHERE id = ?',
      [req.user.userId]
    );
    
    if (users.length === 0) {
      return res.status(404).json({ error: '用户不存在' });
    }
    
    res.json({
      success: true,
      user: users[0]
    });
  } catch (error) {
    console.error('获取用户信息错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 更新用户信息
app.put('/api/user/profile', authenticateToken, upload.single('avatar'), async (req, res) => {
  if (!requireDB(res)) return;
  
  try {
    const { nickname } = req.body;
    const userId = req.user.userId;
    
    // 验证昵称
    if (!nickname || nickname.trim().length < 2 || nickname.trim().length > 20) {
      return res.status(400).json({ 
        success: false, 
        message: '昵称长度应为2-20个字符' 
      });
    }
    
    // 准备更新数据
    let updateFields = [];
    let updateValues = [];
    
    // 更新昵称
    updateFields.push('nickname = ?');
    updateValues.push(nickname.trim());
    
    // 处理头像上传
    let avatarUrl = null;
    if (req.file) {
      // 生成头像访问URL
      avatarUrl = `${BASE_URL}/uploads/${req.file.filename}`;
      updateFields.push('avatar_url = ?');
      updateValues.push(avatarUrl);
      
      // 删除旧头像文件（如果存在且不是默认头像）
      try {
        const [oldUser] = await pool.query('SELECT avatar_url FROM users WHERE id = ?', [userId]);
        if (oldUser.length > 0 && oldUser[0].avatar_url) {
          const oldAvatarUrl = oldUser[0].avatar_url;
          if (oldAvatarUrl.includes('/uploads/')) {
            const oldFilename = path.basename(oldAvatarUrl);
            const oldFilePath = path.join(uploadsDir, oldFilename);
            if (fs.existsSync(oldFilePath)) {
              fs.unlinkSync(oldFilePath);
            }
          }
        }
      } catch (error) {
        console.error('删除旧头像文件失败:', error);
        // 不影响主流程，继续执行
      }
    }
    
    // 执行更新
    updateValues.push(userId);
    const updateSql = `UPDATE users SET ${updateFields.join(', ')} WHERE id = ?`;
    
    await pool.query(updateSql, updateValues);
    
    res.json({
      success: true,
      message: '用户信息更新成功',
      avatarUrl: avatarUrl
    });
    
  } catch (error) {
    console.error('更新用户信息错误:', error);
    
    // 如果上传了文件但更新失败，删除已上传的文件
    if (req.file) {
      try {
        fs.unlinkSync(req.file.path);
      } catch (unlinkError) {
        console.error('删除上传文件失败:', unlinkError);
      }
    }
    
    res.status(500).json({ 
      success: false, 
      message: '服务器错误，请稍后重试' 
    });
  }
});

// 用户登出
app.post('/api/auth/logout', authenticateToken, async (req, res) => {
  if (!requireDB(res)) return;
  
  try {
    // 删除用户的所有会话
    await pool.query('DELETE FROM user_sessions WHERE user_id = ?', [req.user.userId]);
    
    res.json({
      success: true,
      message: '登出成功'
    });
    
  } catch (err) {
    console.error('登出错误:', err);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 列出所有社群
app.get('/api/communities', async (req, res) => {
  if (!requireDB(res)) return;
  try {
    const [rows] = await pool.query(
      'SELECT c.*, (SELECT COUNT(*) FROM community_members cm WHERE cm.community_id = c.id) AS members_count FROM communities c ORDER BY c.created_at DESC'
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

function requireDB(res) {
  if (!pool) {
    res.status(503).json({ error: 'Database not initialized' });
    return false;
  }
  return true;
}

// 获取社群详情
app.get('/api/communities/:id', async (req, res) => {
  if (!requireDB(res)) return;
  const id = parseInt(req.params.id, 10);
  try {
    const [commRows] = await pool.query('SELECT * FROM communities WHERE id = ?', [id]);
    if (commRows.length === 0) return res.status(404).json({ error: 'Community not found' });
    const community = commRows[0];

    const [[members]] = await pool.query('SELECT COUNT(*) AS count FROM community_members WHERE community_id = ?', [id]);
    const [[upcoming]] = await pool.query('SELECT COUNT(*) AS count FROM activities WHERE community_id = ? AND status = "open" AND start_time >= NOW()', [id]);
    const [[past]] = await pool.query('SELECT COUNT(*) AS count FROM activities WHERE community_id = ? AND (status = "closed" OR (end_time IS NOT NULL AND end_time < NOW()) OR start_time < NOW())', [id]);

    res.json({
      ...community,
      stats: {
        members: members.count,
        upcoming_activities: upcoming.count,
        past_activities: past.count,
      },
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

// 获取社群的活动列表（status=upcoming|past，可选）
app.get('/api/communities/:id/activities', async (req, res) => {
  if (!requireDB(res)) return;
  const id = parseInt(req.params.id, 10);
  const { status } = req.query;
  try {
    let sql = 'SELECT * FROM activities WHERE community_id = ?';
    const params = [id];
    if (status === 'upcoming') {
      sql += ' AND status = "open" AND start_time >= NOW() ORDER BY start_time ASC';
    } else if (status === 'past') {
      sql += ' AND (status = "closed" OR (end_time IS NOT NULL AND end_time < NOW()) OR start_time < NOW()) ORDER BY start_time DESC';
    } else {
      sql += ' ORDER BY start_time DESC';
    }
    const [rows] = await pool.query(sql, params);
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

// 加入社群
app.post('/api/communities/:id/join', async (req, res) => {
  if (!requireDB(res)) return;
  const id = parseInt(req.params.id, 10);
  const userId = parseInt((req.body && req.body.user_id) || '1', 10);
  try {
    await pool.query(
      'INSERT INTO community_members (community_id, user_id, role) VALUES (?, ?, "member") ON DUPLICATE KEY UPDATE joined_at = CURRENT_TIMESTAMP',
      [id, userId]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

// 退出社群
app.delete('/api/communities/:id/join', async (req, res) => {
  if (!requireDB(res)) return;
  const id = parseInt(req.params.id, 10);
  const userId = parseInt((req.body && req.body.user_id) || '1', 10);
  try {
    await pool.query('DELETE FROM community_members WHERE community_id = ? AND user_id = ?', [id, userId]);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ==================== 用户管理API ====================

// 获取仪表盘统计数据（管理员功能）
app.get('/api/admin/stats', authenticateAdmin, async (req, res) => {
  if (!requireDB(res)) return;
  
  try {
    // 获取用户总数
    const [userCountResult] = await pool.execute(
      'SELECT COUNT(*) as total FROM users'
    );
    const userCount = userCountResult[0].total;

    // 获取活动总数
    const [activityCountResult] = await pool.execute(
      'SELECT COUNT(*) as total FROM activities'
    );
    const activityCount = activityCountResult[0].total;

    // 获取社群总数（暂时设为0，因为还没有社群表）
    const communityCount = 0;

    // 计算活跃度（这里简单计算为有报名记录的用户比例）
    const [activeUsersResult] = await pool.execute(
      'SELECT COUNT(DISTINCT user_id) as active FROM activity_registrations WHERE status = "confirmed"'
    );
    const activeUsers = activeUsersResult[0].active;
    const activityRate = userCount > 0 ? Math.round((activeUsers / userCount) * 100) : 0;

    res.json({
      success: true,
      data: {
        userCount,
        activityCount,
        communityCount,
        activityRate: `${activityRate}%`
      }
    });
  } catch (error) {
    console.error('获取统计数据失败:', error);
    res.status(500).json({
      success: false,
      error: '获取统计数据失败'
    });
  }
});

// 获取最近活动（管理员功能）
app.get('/api/admin/recent-activities', authenticateAdmin, async (req, res) => {
  if (!requireDB(res)) return;
  
  try {
    const [activities] = await pool.execute(`
      SELECT 
        a.id,
        a.title,
        a.created_at,
        a.current_participants,
        a.max_participants,
        a.activity_time,
        a.status
      FROM activities a
      ORDER BY a.created_at DESC
      LIMIT 3
    `);

    res.json({
      success: true,
      data: activities
    });
  } catch (error) {
    console.error('获取最近活动失败:', error);
    res.status(500).json({
      success: false,
      error: '获取最近活动失败'
    });
  }
});

// 获取用户列表（管理员功能）
app.get('/api/admin/users', authenticateToken, async (req, res) => {
  if (!requireDB(res)) return;
  
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const search = req.query.search || '';
    const offset = (page - 1) * limit;
    
    let whereClause = '';
    let queryParams = [];
    
    if (search) {
      whereClause = 'WHERE username LIKE ? OR email LIKE ? OR nickname LIKE ?';
      const searchPattern = `%${search}%`;
      queryParams = [searchPattern, searchPattern, searchPattern];
    }
    
    // 获取用户列表
    const [users] = await pool.query(
      `SELECT id, username, email, nickname, avatar_url, location, grade, bio, points, role, is_active, created_at, updated_at, last_login_at 
       FROM users ${whereClause} 
       ORDER BY 
         CASE WHEN role = 'admin' THEN 0 ELSE 1 END,
         created_at ASC
       LIMIT ? OFFSET ?`,
      [...queryParams, limit, offset]
    );
    
    // 获取总数
    const [countResult] = await pool.query(
      `SELECT COUNT(*) as total FROM users ${whereClause}`,
      queryParams
    );
    
    const total = countResult[0].total;
    const totalPages = Math.ceil(total / limit);
    
    res.json({
      success: true,
      data: {
        users,
        pagination: {
          page,
          limit,
          total,
          totalPages,
          hasNext: page < totalPages,
          hasPrev: page > 1
        }
      }
    });
    
  } catch (err) {
    console.error('获取用户列表错误:', err);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 获取当前用户资料（需要登录）
app.get('/api/user/profile', authenticateToken, async (req, res) => {
  if (!requireDB(res)) return;
  
  try {
    const userId = req.user.userId;
    
    const [users] = await pool.query(
      'SELECT id, username, email, nickname, avatar_url, location, grade, bio, points, is_active, created_at, updated_at, last_login_at FROM users WHERE id = ?',
      [userId]
    );
    
    if (users.length === 0) {
      return res.status(404).json({ error: '用户不存在' });
    }
    
    res.json({
      success: true,
      data: users[0]
    });
    
  } catch (err) {
    console.error('获取用户资料错误:', err);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 获取单个用户详情（管理员功能）
app.get('/api/admin/users/:id', authenticateToken, async (req, res) => {
  if (!requireDB(res)) return;
  
  try {
    const userId = parseInt(req.params.id);
    
    const [users] = await pool.query(
      'SELECT id, username, email, nickname, avatar_url, location, grade, bio, points, is_active, created_at, updated_at, last_login_at FROM users WHERE id = ?',
      [userId]
    );
    
    if (users.length === 0) {
      return res.status(404).json({ error: '用户不存在' });
    }
    
    res.json({
      success: true,
      data: users[0]
    });
    
  } catch (err) {
    console.error('获取用户详情错误:', err);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 创建用户（管理员功能）
app.post('/api/admin/users', authenticateToken, async (req, res) => {
  if (!requireDB(res)) return;
  
  try {
    const { username, email, password, nickname, location, grade, bio } = req.body;
    
    // 验证必填字段
    if (!username || !email || !password) {
      return res.status(400).json({ error: '用户名、邮箱和密码不能为空' });
    }
    
    if (password.length < 6) {
      return res.status(400).json({ error: '密码长度至少6位' });
    }
    
    // 检查用户名和邮箱是否已存在
    const [existingUsers] = await pool.query(
      'SELECT id FROM users WHERE username = ? OR email = ?',
      [username, email]
    );
    
    if (existingUsers.length > 0) {
      return res.status(409).json({ error: '用户名或邮箱已存在' });
    }
    
    // 加密密码
    const saltRounds = 10;
    const passwordHash = await bcrypt.hash(password, saltRounds);
    
    // 插入新用户
    const [result] = await pool.query(
      'INSERT INTO users (username, email, password_hash, nickname, location, grade, bio) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [username, email, passwordHash, nickname || username, location, grade, bio]
    );
    
    const newUserId = result.insertId;
    
    // 获取新创建的用户信息
    const [newUser] = await pool.query(
      'SELECT id, username, email, nickname, avatar_url, location, grade, bio, points, is_active, created_at FROM users WHERE id = ?',
      [newUserId]
    );
    
    res.status(201).json({
      success: true,
      message: '用户创建成功',
      data: newUser[0]
    });
    
  } catch (err) {
    console.error('创建用户错误:', err);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 更新用户信息（管理员功能）
app.put('/api/admin/users/:id', authenticateToken, async (req, res) => {
  if (!requireDB(res)) return;
  
  try {
    const userId = parseInt(req.params.id);
    const { username, email, nickname, location, grade, bio, points, is_active, role } = req.body;
    
    // 检查用户是否存在
    const [existingUser] = await pool.query('SELECT id FROM users WHERE id = ?', [userId]);
    if (existingUser.length === 0) {
      return res.status(404).json({ error: '用户不存在' });
    }
    
    // 检查用户名和邮箱是否被其他用户使用
    if (username || email) {
      const [duplicateUsers] = await pool.query(
        'SELECT id FROM users WHERE (username = ? OR email = ?) AND id != ?',
        [username, email, userId]
      );
      
      if (duplicateUsers.length > 0) {
        return res.status(409).json({ error: '用户名或邮箱已被其他用户使用' });
      }
    }
    
    // 构建更新字段
    const updateFields = [];
    const updateValues = [];
    
    if (username !== undefined) {
      updateFields.push('username = ?');
      updateValues.push(username);
    }
    if (email !== undefined) {
      updateFields.push('email = ?');
      updateValues.push(email);
    }
    if (nickname !== undefined) {
      updateFields.push('nickname = ?');
      updateValues.push(nickname);
    }
    if (location !== undefined) {
      updateFields.push('location = ?');
      updateValues.push(location);
    }
    if (grade !== undefined) {
      updateFields.push('grade = ?');
      updateValues.push(grade);
    }
    if (bio !== undefined) {
      updateFields.push('bio = ?');
      updateValues.push(bio);
    }
    if (points !== undefined) {
      updateFields.push('points = ?');
      updateValues.push(parseInt(points));
    }
    if (is_active !== undefined) {
      updateFields.push('is_active = ?');
      updateValues.push(Boolean(is_active));
    }
    if (role !== undefined) {
      // 验证角色值
      if (!['user', 'admin'].includes(role)) {
        return res.status(400).json({ error: '无效的角色值' });
      }
      updateFields.push('role = ?');
      updateValues.push(role);
    }
    
    if (updateFields.length === 0) {
      return res.status(400).json({ error: '没有提供要更新的字段' });
    }
    
    updateValues.push(userId);
    
    // 执行更新
    await pool.query(
      `UPDATE users SET ${updateFields.join(', ')} WHERE id = ?`,
      updateValues
    );
    
    // 获取更新后的用户信息
    const [updatedUser] = await pool.query(
      'SELECT id, username, email, nickname, avatar_url, location, grade, bio, points, role, is_active, created_at, updated_at FROM users WHERE id = ?',
      [userId]
    );
    
    res.json({
      success: true,
      message: '用户信息更新成功',
      data: updatedUser[0]
    });
    
  } catch (err) {
    console.error('更新用户错误:', err);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 删除用户（管理员功能）
app.delete('/api/admin/users/:id', authenticateToken, async (req, res) => {
  if (!requireDB(res)) return;
  
  try {
    const userId = parseInt(req.params.id);
    
    // 检查用户是否存在
    const [existingUser] = await pool.query('SELECT id FROM users WHERE id = ?', [userId]);
    if (existingUser.length === 0) {
      return res.status(404).json({ error: '用户不存在' });
    }
    
    // 删除用户（会级联删除相关的会话记录）
    await pool.query('DELETE FROM users WHERE id = ?', [userId]);
    
    res.json({
      success: true,
      message: '用户删除成功'
    });
    
  } catch (err) {
    console.error('删除用户错误:', err);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 批量操作用户状态（管理员功能）
app.patch('/api/admin/users/batch-status', authenticateToken, async (req, res) => {
  if (!requireDB(res)) return;
  
  try {
    const { userIds, is_active } = req.body;
    
    if (!Array.isArray(userIds) || userIds.length === 0) {
      return res.status(400).json({ error: '请提供有效的用户ID列表' });
    }
    
    if (typeof is_active !== 'boolean') {
      return res.status(400).json({ error: '请提供有效的状态值' });
    }
    
    // 批量更新用户状态
    const placeholders = userIds.map(() => '?').join(',');
    await pool.query(
      `UPDATE users SET is_active = ? WHERE id IN (${placeholders})`,
      [is_active, ...userIds]
    );
    
    res.json({
      success: true,
      message: `成功${is_active ? '启用' : '禁用'}${userIds.length}个用户`
    });
    
  } catch (err) {
    console.error('批量更新用户状态错误:', err);
    res.status(500).json({ error: '服务器错误' });
  }
});

// ==================== 活动管理 API ====================

// 获取活动列表（公开接口）
app.get('/api/activities', async (req, res) => {
  if (!requireDB(res)) return;
  
  try {
    const { status = 'published', category, limit = 20, offset = 0 } = req.query;
    
    let query = `
      SELECT a.*, u.nickname as organizer_name 
      FROM activities a 
      LEFT JOIN users u ON a.organizer_id = u.id 
      WHERE a.status = ?
    `;
    const params = [status];
    
    if (category) {
      query += ' AND a.category = ?';
      params.push(category);
    }
    
    query += ' ORDER BY a.activity_time ASC LIMIT ? OFFSET ?';
    params.push(parseInt(limit), parseInt(offset));
    
    const [activities] = await pool.query(query, params);
    
    res.json({
      success: true,
      data: activities
    });
    
  } catch (err) {
    console.error('获取活动列表错误:', err);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 获取单个活动详情（公开接口，可选登录）
app.get('/api/activities/:id', async (req, res) => {
  if (!requireDB(res)) return;
  
  try {
    const activityId = parseInt(req.params.id);
    let userId = null;
    
    // 尝试获取用户信息（可选登录）
    const authHeader = req.headers['authorization'];
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.substring(7);
      try {
        const decoded = jwt.verify(token, JWT_SECRET);
        userId = decoded.userId;
      } catch (err) {
        // 忽略token验证错误，继续作为未登录用户处理
      }
    }
    
    const [activities] = await pool.query(`
      SELECT a.*, u.nickname as organizer_name, u.avatar_url as organizer_avatar
      FROM activities a 
      LEFT JOIN users u ON a.organizer_id = u.id 
      WHERE a.id = ?
    `, [activityId]);
    
    if (activities.length === 0) {
      return res.status(404).json({ error: '活动不存在' });
    }
    
    const activity = activities[0];
    
    // 如果用户已登录，检查报名状态
    let isRegistered = false;
    if (userId) {
      const [registrations] = await pool.query(`
        SELECT id FROM activity_registrations 
        WHERE activity_id = ? AND user_id = ? AND status = 'confirmed'
      `, [activityId, userId]);
      
      isRegistered = registrations.length > 0;
    }
    
    res.json({
      success: true,
      data: {
        ...activity,
        isRegistered: isRegistered
      }
    });
    
  } catch (err) {
    console.error('获取活动详情错误:', err);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 活动报名（需要登录）
app.post('/api/activities/:id/register', authenticateToken, async (req, res) => {
  if (!requireDB(res)) return;
  
  try {
    const activityId = parseInt(req.params.id);
    const userId = req.user.userId;
    const { notes = '' } = req.body;
    
    console.log(`[报名请求] 用户 ${userId} 尝试报名活动 ${activityId}`);
    
    // 检查活动是否存在且可报名
    const [activities] = await pool.query(`
      SELECT id, title, max_participants, current_participants, status, activity_time
      FROM activities 
      WHERE id = ? AND status = 'published'
    `, [activityId]);
    
    if (activities.length === 0) {
      console.log(`[报名失败] 活动 ${activityId} 不存在或不可报名`);
      return res.status(404).json({ error: '活动不存在或不可报名' });
    }
    
    const activity = activities[0];
    console.log(`[活动状态] 活动 ${activityId}: 当前人数 ${activity.current_participants}/${activity.max_participants}`);
    
    // 检查活动是否已满员
    if (activity.current_participants >= activity.max_participants) {
      console.log(`[报名失败] 活动 ${activityId} 已满员`);
      return res.status(400).json({ error: '活动已满员' });
    }
    
    // 检查活动是否已过期
    if (new Date(activity.activity_time) < new Date()) {
      console.log(`[报名失败] 活动 ${activityId} 已过期`);
      return res.status(400).json({ error: '活动已过期' });
    }
    
    // 检查是否已报名（状态为confirmed的记录）
    const [existingRegistration] = await pool.query(`
      SELECT id FROM activity_registrations 
      WHERE activity_id = ? AND user_id = ? AND status = 'confirmed'
    `, [activityId, userId]);

    if (existingRegistration.length > 0) {
      console.log(`[报名失败] 用户 ${userId} 已报名活动 ${activityId}`);
      return res.status(400).json({ error: '您已报名此活动' });
    }

    console.log(`[开始事务] 用户 ${userId} 报名活动 ${activityId}`);
    
    // 开始事务
    const connection = await pool.getConnection();
    await connection.beginTransaction();

    try {
      // 插入新的报名记录（因为取消报名时已经删除了记录）
      const [insertResult] = await connection.query(`
        INSERT INTO activity_registrations (activity_id, user_id, notes, status)
        VALUES (?, ?, ?, 'confirmed')
      `, [activityId, userId, notes]);
      
      console.log(`[插入记录] 报名记录插入成功，ID: ${insertResult.insertId}`);
      console.log(`[触发器] 数据库触发器将自动更新活动参与人数`);
      
      await connection.commit();
      console.log(`[事务提交] 用户 ${userId} 报名活动 ${activityId} 成功`);
      
      res.json({
        success: true,
        message: '报名成功'
      });
      
    } catch (err) {
      await connection.rollback();
      console.error(`[事务回滚] 用户 ${userId} 报名活动 ${activityId} 失败:`, err);
      throw err;
    } finally {
      connection.release();
    }
    
  } catch (err) {
    console.error('活动报名错误:', err);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 取消活动报名（需要登录）
app.delete('/api/activities/:id/register', authenticateToken, async (req, res) => {
  if (!requireDB(res)) return;
  
  try {
    const activityId = parseInt(req.params.id);
    const userId = req.user.userId; // 修正字段名，使用userId而不是id
    
    // 检查是否已报名此活动（状态为confirmed）
    const [existingRegistration] = await pool.query(`
      SELECT id FROM activity_registrations 
      WHERE activity_id = ? AND user_id = ? AND status = 'confirmed'
    `, [activityId, userId]);
    
    if (existingRegistration.length === 0) {
      return res.status(404).json({ error: '未找到报名记录' });
    }
    
    // 开始事务
    const connection = await pool.getConnection();
    await connection.beginTransaction();
    
    try {
      // 直接删除报名记录
      await connection.query(`
        DELETE FROM activity_registrations 
        WHERE activity_id = ? AND user_id = ? AND status = 'confirmed'
      `, [activityId, userId]);
      
      console.log(`[删除记录] 报名记录删除成功`);
      console.log(`[触发器] 数据库触发器将自动更新活动参与人数`);
      
      await connection.commit();
      
      res.json({
        success: true,
        message: '取消报名成功'
      });
      
    } catch (err) {
      await connection.rollback();
      throw err;
    } finally {
      connection.release();
    }
    
  } catch (err) {
    console.error('取消报名错误:', err);
    res.status(500).json({ error: '服务器错误' });
  }
});

// ==================== 管理员活动管理 API ====================

// 获取所有管理员活动
app.get('/api/admin/activities', authenticateAdmin, async (req, res) => {
  if (!requireDB(res)) return;
  
  try {
    const { status, category, limit = 50, offset = 0 } = req.query;
    
    let query = `
      SELECT a.*, u.nickname as organizer_name 
      FROM activities a 
      LEFT JOIN users u ON a.organizer_id = u.id 
      WHERE 1=1
    `;
    const params = [];
    
    if (status) {
      query += ' AND a.status = ?';
      params.push(status);
    }
    
    if (category) {
      query += ' AND a.category = ?';
      params.push(category);
    }
    
    query += ' ORDER BY a.created_at DESC LIMIT ? OFFSET ?';
    params.push(parseInt(limit), parseInt(offset));
    
    const [activities] = await pool.query(query, params);
    
    // 获取总数
    let countQuery = 'SELECT COUNT(*) as total FROM activities WHERE 1=1';
    const countParams = [];
    
    if (status) {
      countQuery += ' AND status = ?';
      countParams.push(status);
    }
    
    if (category) {
      countQuery += ' AND category = ?';
      countParams.push(category);
    }
    
    const [countResult] = await pool.query(countQuery, countParams);
    
    res.json({
      success: true,
      data: activities,
      total: countResult[0].total
    });
    
  } catch (err) {
    console.error('获取活动列表错误:', err);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 创建活动（管理员）
// 创建活动的multer配置，支持封面图片和精彩回顾图片
const uploadActivityWithCover = multer({
  storage: activityImageStorage,
  limits: {
    fileSize: 10 * 1024 * 1024, // 10MB限制
    files: 16 // 最多16张图片（1张封面 + 10张精彩回顾 + 5张描述图片）
  },
  fileFilter: function (req, file, cb) {
    if (file.mimetype.startsWith('image/')) {
      cb(null, true);
    } else {
      cb(new Error('只允许上传图片文件'), false);
    }
  }
});

app.post('/api/admin/activities', authenticateAdmin, uploadActivityWithCover.fields([
  { name: 'cover_image', maxCount: 1 },
  { name: 'gallery', maxCount: 10 },
  { name: 'description_images', maxCount: 5 }
]), async (req, res) => {
  if (!requireDB(res)) return;
  
  try {
    const {
      title, description, activity_time, location,
      max_participants, fee = 0, category, requirements, notes, status = 'draft'
    } = req.body;
    
    // 验证必填字段
    if (!title || !activity_time || !location || !max_participants) {
      return res.status(400).json({ error: '请填写所有必填字段' });
    }
    
    const organizerId = req.user.id;
    
    // 处理封面图片
    let coverImageUrl = null;
    if (req.files && req.files.cover_image && req.files.cover_image.length > 0) {
      const coverFile = req.files.cover_image[0];
      coverImageUrl = `${BASE_URL}/uploads/${coverFile.filename}`;
    }
    
    // 处理精彩回顾图片
    let galleryImages = null;
    if (req.files && req.files.gallery && req.files.gallery.length > 0) {
      galleryImages = req.files.gallery.map(file => ({
        filename: file.filename,
        originalname: file.originalname,
        url: `${BASE_URL}/uploads/${file.filename}`,
        size: file.size
      }));
    }
    
    // 处理活动描述图片
    let descriptionImages = null;
    if (req.files && req.files.description_images && req.files.description_images.length > 0) {
      descriptionImages = req.files.description_images.map(file => ({
        filename: file.filename,
        originalname: file.originalname,
        url: `${BASE_URL}/uploads/${file.filename}`,
        size: file.size
      }));
    }
    
    // 转换日期时间格式
    const formattedDateTime = new Date(activity_time).toISOString().slice(0, 19).replace('T', ' ');
    
    const [result] = await pool.query(`
      INSERT INTO activities (
        title, description, cover_image, activity_time, location,
        max_participants, fee, organizer_id, category, requirements, notes, status, gallery, description_images
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [
      title, description, coverImageUrl, formattedDateTime, location,
      max_participants, fee, organizerId, category, requirements, notes, status,
      galleryImages ? JSON.stringify(galleryImages) : null,
      descriptionImages ? JSON.stringify(descriptionImages) : null
    ]);
    
    // 获取创建的活动
    const [newActivity] = await pool.query(`
      SELECT a.*, u.nickname as organizer_name 
      FROM activities a 
      LEFT JOIN users u ON a.organizer_id = u.id 
      WHERE a.id = ?
    `, [result.insertId]);
    
    res.status(201).json({
      success: true,
      data: newActivity[0],
      message: '活动创建成功'
    });
    
  } catch (err) {
    console.error('创建活动错误:', err);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 获取单个活动详情（管理员）
app.get('/api/admin/activities/:id', authenticateAdmin, async (req, res) => {
  if (!requireDB(res)) return;
  
  try {
    const activityId = parseInt(req.params.id);
    
    const [activities] = await pool.query(`
      SELECT a.*, u.nickname as organizer_name, u.avatar_url as organizer_avatar
      FROM activities a 
      LEFT JOIN users u ON a.organizer_id = u.id 
      WHERE a.id = ?
    `, [activityId]);
    
    if (activities.length === 0) {
      return res.status(404).json({ error: '活动不存在' });
    }
    
    res.json({
      success: true,
      data: activities[0]
    });
    
  } catch (err) {
    console.error('获取活动详情错误:', err);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 更新活动（管理员）
app.put('/api/admin/activities/:id', authenticateAdmin, uploadActivityWithCover.fields([
  { name: 'cover_image', maxCount: 1 },
  { name: 'gallery', maxCount: 10 },
  { name: 'description_images', maxCount: 5 }
]), async (req, res) => {
  if (!requireDB(res)) return;
  
  try {
    const activityId = parseInt(req.params.id);
    const {
      title, description, activity_time, location,
      max_participants, fee, status, category, requirements, notes
    } = req.body;
    
    // 检查活动是否存在
    const [existingActivity] = await pool.query('SELECT id, gallery, cover_image FROM activities WHERE id = ?', [activityId]);
    if (existingActivity.length === 0) {
      return res.status(404).json({ error: '活动不存在' });
    }
    
    // 构建更新字段
    const updateFields = [];
    const updateValues = [];
    
    if (title !== undefined) {
      updateFields.push('title = ?');
      updateValues.push(title);
    }
    if (description !== undefined) {
      updateFields.push('description = ?');
      updateValues.push(description);
    }
    
    // 处理封面图片上传
    if (req.files && req.files.cover_image && req.files.cover_image.length > 0) {
      const coverFile = req.files.cover_image[0];
      const coverImageUrl = `${BASE_URL}/uploads/${coverFile.filename}`;
      updateFields.push('cover_image = ?');
      updateValues.push(coverImageUrl);
    }
    
    if (activity_time !== undefined) {
      updateFields.push('activity_time = ?');
      // 转换日期时间格式
      const formattedDateTime = new Date(activity_time).toISOString().slice(0, 19).replace('T', ' ');
      updateValues.push(formattedDateTime);
    }
    if (location !== undefined) {
      updateFields.push('location = ?');
      updateValues.push(location);
    }
    if (max_participants !== undefined) {
      updateFields.push('max_participants = ?');
      updateValues.push(max_participants);
    }
    if (fee !== undefined) {
      updateFields.push('fee = ?');
      updateValues.push(fee);
    }
    if (status !== undefined) {
      updateFields.push('status = ?');
      updateValues.push(status);
    }
    if (category !== undefined) {
      updateFields.push('category = ?');
      updateValues.push(category);
    }
    if (requirements !== undefined) {
      updateFields.push('requirements = ?');
      updateValues.push(requirements);
    }
    if (notes !== undefined) {
      updateFields.push('notes = ?');
      updateValues.push(notes);
    }
    
    // 处理精彩回顾图片上传
    console.log('🔍 [Backend Gallery] 开始检查图片上传');
    console.log('📋 [Backend Gallery] req.files:', req.files ? Object.keys(req.files) : 'null');
    console.log('📋 [Backend Gallery] req.files.gallery存在:', !!(req.files && req.files.gallery));
    console.log('📋 [Backend Gallery] req.files.gallery长度:', req.files && req.files.gallery ? req.files.gallery.length : 0);
    console.log('📋 [Backend Gallery] req.body.existingGalleryImages:', req.body.existingGalleryImages);
    
    if (req.files && req.files.gallery && req.files.gallery.length > 0) {
      console.log('🖼️ [Backend Gallery] 接收到精彩回顾图片上传请求');
      console.log('📁 [Backend Gallery] 上传的图片数量:', req.files.gallery.length);
      console.log('📁 [Backend Gallery] 图片详情:', req.files.gallery.map(f => ({
        filename: f.filename,
        originalname: f.originalname,
        size: f.size,
        mimetype: f.mimetype
      })));
      
      // 获取现有的gallery数据
      const currentGallery = existingActivity[0].gallery;
      console.log('📋 [Backend Gallery] 现有gallery数据:', currentGallery);
      
      // 获取前端发送的现有图片信息
      let existingImages = [];
      if (req.body.existingGalleryImages) {
        try {
          existingImages = JSON.parse(req.body.existingGalleryImages);
          console.log('📤 [Backend Gallery] 前端发送的现有图片:', existingImages);
        } catch (e) {
          console.error('❌ [Backend Gallery] 解析现有图片信息失败:', e);
        }
      } else {
        console.log('📋 [Backend Gallery] 没有现有图片信息');
      }
      
      // 新上传的图片
      const newImages = req.files.gallery.map(file => ({
        filename: file.filename,
        originalname: file.originalname,
        url: `${BASE_URL}/uploads/${file.filename}`,
        size: file.size
      }));
      
      console.log('✨ [Backend Gallery] 新图片数据:', newImages);
      
      // 合并现有图片和新图片
      const finalImages = [...existingImages, ...newImages];
      console.log('🔗 [Backend Gallery] 合并后的图片数据:', finalImages);
      
      updateFields.push('gallery = ?');
      updateValues.push(JSON.stringify(finalImages));
      
      console.log('💾 [Backend Gallery] 将要存储的JSON数据:', JSON.stringify(finalImages));
    } else if (req.body.existingGalleryImages) {
      // 只有现有图片，没有新上传的图片
      console.log('📋 [Backend Gallery] 只处理现有图片，没有新上传');
      try {
        const existingImages = JSON.parse(req.body.existingGalleryImages);
        console.log('📋 [Backend Gallery] 仅保存现有图片:', existingImages);
        
        updateFields.push('gallery = ?');
        updateValues.push(JSON.stringify(existingImages));
        
        console.log('💾 [Backend Gallery] 将要存储的JSON数据:', JSON.stringify(existingImages));
      } catch (e) {
        console.error('❌ [Backend Gallery] 解析现有图片信息失败:', e);
      }
    } else {
      console.log('⚠️ [Backend Gallery] 没有图片上传，也没有现有图片信息');
    }
    
    // 处理活动描述图片上传
    console.log('🔍 [Backend Description] 开始检查描述图片上传');
    console.log('📋 [Backend Description] req.files.description_images存在:', !!(req.files && req.files.description_images));
    console.log('📋 [Backend Description] req.files.description_images长度:', req.files && req.files.description_images ? req.files.description_images.length : 0);
    console.log('📋 [Backend Description] req.body.existingDescriptionImages:', req.body.existingDescriptionImages);
    
    if (req.files && req.files.description_images && req.files.description_images.length > 0) {
      console.log('🖼️ [Backend Description] 接收到活动描述图片上传请求');
      console.log('📁 [Backend Description] 上传的图片数量:', req.files.description_images.length);
      console.log('📁 [Backend Description] 图片详情:', req.files.description_images.map(f => ({
        filename: f.filename,
        originalname: f.originalname,
        size: f.size,
        mimetype: f.mimetype
      })));
      
      // 获取现有的description_images数据
      const currentDescriptionImages = existingActivity[0].description_images;
      console.log('📋 [Backend Description] 现有description_images数据:', currentDescriptionImages);
      
      // 获取前端发送的现有图片信息
      let existingDescImages = [];
      if (req.body.existingDescriptionImages) {
        try {
          existingDescImages = JSON.parse(req.body.existingDescriptionImages);
          console.log('📤 [Backend Description] 前端发送的现有描述图片:', existingDescImages);
        } catch (e) {
          console.error('❌ [Backend Description] 解析现有描述图片信息失败:', e);
        }
      } else {
        console.log('📋 [Backend Description] 没有现有描述图片信息');
      }
      
      // 新上传的描述图片
      const newDescImages = req.files.description_images.map(file => ({
        filename: file.filename,
        originalname: file.originalname,
        url: `${BASE_URL}/uploads/${file.filename}`,
        size: file.size
      }));
      
      console.log('✨ [Backend Description] 新描述图片数据:', newDescImages);
      
      // 合并现有图片和新图片
      const finalDescImages = [...existingDescImages, ...newDescImages];
      console.log('🔗 [Backend Description] 合并后的描述图片数据:', finalDescImages);
      
      updateFields.push('description_images = ?');
      updateValues.push(JSON.stringify(finalDescImages));
      
      console.log('💾 [Backend Description] 将要存储的JSON数据:', JSON.stringify(finalDescImages));
    } else if (req.body.existingDescriptionImages) {
      // 只有现有图片，没有新上传的图片
      console.log('📋 [Backend Description] 只处理现有描述图片，没有新上传');
      try {
        const existingDescImages = JSON.parse(req.body.existingDescriptionImages);
        console.log('📋 [Backend Description] 仅保存现有描述图片:', existingDescImages);
        
        updateFields.push('description_images = ?');
        updateValues.push(JSON.stringify(existingDescImages));
        
        console.log('💾 [Backend Description] 将要存储的JSON数据:', JSON.stringify(existingDescImages));
      } catch (e) {
        console.error('❌ [Backend Description] 解析现有描述图片信息失败:', e);
      }
    } else {
      console.log('⚠️ [Backend Description] 没有描述图片上传，也没有现有描述图片信息');
    }
    
    if (updateFields.length === 0) {
      return res.status(400).json({ error: '没有提供要更新的字段' });
    }
    
    updateValues.push(activityId);
    
    console.log('🔍 [Backend Update] 准备执行SQL更新');
    console.log('📝 [Backend Update] SQL语句:', `UPDATE activities SET ${updateFields.join(', ')} WHERE id = ?`);
    console.log('📋 [Backend Update] 参数值:', updateValues);
    
    const updateResult = await pool.query(
      `UPDATE activities SET ${updateFields.join(', ')} WHERE id = ?`,
      updateValues
    );
    
    console.log('✅ [Backend Update] SQL执行结果:', updateResult[0]);
    console.log('📊 [Backend Update] 影响行数:', updateResult[0].affectedRows);
    
    // 获取更新后的活动
    const [updatedActivity] = await pool.query(`
      SELECT a.*, u.nickname as organizer_name 
      FROM activities a 
      LEFT JOIN users u ON a.organizer_id = u.id 
      WHERE a.id = ?
    `, [activityId]);
    
    console.log('🔍 [Backend Update] 查询更新后的活动数据');
    console.log('📋 [Backend Update] 更新后的活动:', updatedActivity[0]);
    console.log('🖼️ [Backend Update] 更新后的gallery字段:', updatedActivity[0]?.gallery);
    
    res.json({
      success: true,
      data: updatedActivity[0],
      message: '活动更新成功'
    });
    
  } catch (err) {
    console.error('更新活动错误:', err);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 删除活动（管理员）
app.delete('/api/admin/activities/:id', authenticateAdmin, async (req, res) => {
  if (!requireDB(res)) return;
  
  try {
    const activityId = parseInt(req.params.id);
    
    // 检查活动是否存在
    const [existingActivity] = await pool.query('SELECT id FROM activities WHERE id = ?', [activityId]);
    if (existingActivity.length === 0) {
      return res.status(404).json({ error: '活动不存在' });
    }
    
    // 删除活动（会级联删除相关的报名记录）
    await pool.query('DELETE FROM activities WHERE id = ?', [activityId]);
    
    res.json({
      success: true,
      message: '活动删除成功'
    });
    
  } catch (err) {
    console.error('删除活动错误:', err);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 获取活动报名列表（管理员）
app.get('/api/admin/activities/:id/registrations', authenticateAdmin, async (req, res) => {
  if (!requireDB(res)) return;
  
  try {
    const activityId = parseInt(req.params.id);
    
    const [registrations] = await pool.query(`
      SELECT 
        ar.*,
        u.username, u.nickname, u.email, u.avatar_url
      FROM activity_registrations ar
      LEFT JOIN users u ON ar.user_id = u.id
      WHERE ar.activity_id = ?
      ORDER BY ar.registration_time DESC
    `, [activityId]);
    
    res.json({
      success: true,
      data: registrations
    });
    
  } catch (err) {
    console.error('获取报名列表错误:', err);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 静态文件服务 - 提供前端页面访问
app.use(express.static(path.resolve(__dirname, '../../')));

// 启动
(async () => {
  if (AUTO_INIT) {
    await initDatabase();
  }
  app.listen(PORT, () => {
    console.log(`[Server] running at http://localhost:${PORT}/`);
  });
})();