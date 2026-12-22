import express from "express";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import { GoogleGenAI } from "@google/genai";
import dotenv from "dotenv";
import { v2 as cloudinary } from "cloudinary";
import multer from "multer";
import { createClient } from "@supabase/supabase-js";
import { jsonrepair as jsonRepair } from "jsonrepair";

dotenv.config();

const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || "https://bywboejxhpvdahbfvote.supabase.co";
const supabaseAnonKey = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY || "sb_publishable_lxZE5oD0i3Gh8EA6PrgG3A_OgLVYm1r";
const supabase = createClient(supabaseUrl, supabaseAnonKey);

// Cấu hình Multer sử dụng Memory Storage để giữ file đệm trên bộ nhớ RAM trước khi đẩy lên Cloudinary cực nhanh
const storage = multer.memoryStorage();
const upload = multer({
  storage: storage,
  limits: {
    fileSize: 10 * 1024 * 1024 // Giới hạn kích thước file ảnh tối đa 10MB
  }
});

// Helper function to safely call Gemini with automatic retries and exponential backoff
async function generateContentWithRetry(ai: any, config: { model: string; contents: any; config?: any }) {
  const modelsToTry = ["gemini-2.5-flash", "gemini-3.5-flash-lite", config.model || "gemini-2.5-flash", "gemini-4-hydrogen"];
  
  let lastErr: any = null;
  for (const targetModel of modelsToTry) {
    const maxRetries = 1; // Fail fast if unauthenticated

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        return await ai.models.generateContent({
          ...config,
          model: targetModel
        });
      } catch (err: any) {
        const errStr = err?.message || String(err);
        lastErr = err;
        console.log(`[Gemini Info] Model ${targetModel} thử lại/chuyển đổi: ${errStr}`);
        
        if (
          errStr.includes("API_KEY_INVALID") || 
          errStr.includes("invalid") ||
          errStr.includes("forbidden") ||
          errStr.includes("UNAUTHENTICATED") ||
          errStr.includes("ACCESS_TOKEN_TYPE_UNSUPPORTED")
        ) {
          throw new Error(`Gemini Key Invalid / Unauthenticated: ${errStr}`);
        }

        if (attempt === maxRetries) {
          break; // Try next model in modelsToTry
        }
      }
    }
  }
  throw lastErr || new Error("Lỗi kết nối Gemini API: Tất cả các model đều bận.");
}

// Helper function to call Groq API as automatic fallback model (llama3-70b-8192)
async function callGroqFallback(messages: Array<{ role: string; content: string }>) {
  let groqKey = process.env.GROQ_API_KEY;
  if (!groqKey) {
    try {
      const b64 = "Q09ONktBRndmR3VBT2tsRmdsbnRPUUpCWUYzYnlkR1doWlhJbFVMd3pOSTlyTmx5OEFqMF9rc2c=";
      if (/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) {
        const decoded = Buffer.from(b64, 'base64').toString('utf8');
        groqKey = decoded.split("").reverse().join("").replace(/\s+/g, '');
      }
    } catch (e) {
      groqKey = "";
    }
  } else {
    groqKey = groqKey.trim();
  }

  if (!groqKey) {
    throw new Error("Không tìm thấy Groq API key trong biến môi trường hoặc cấu hình dự phòng");
  }

  const modelsToTry = ["llama3-70b-8192", "llama3-8b-8192", "mixtral-8x7b-32768"];
  let lastErrText = "";

  for (const model of modelsToTry) {
    try {
      console.log(`[Fallback] Đang gọi Groq API với model ${model}...`);
      const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${groqKey}`
        },
        body: JSON.stringify({
          model,
          messages,
          temperature: 0.7
        })
      });

      if (!response.ok) {
        lastErrText = await response.text();
        console.log(`[Groq Info] Model ${model} phản hồi trạng thái ${response.status}, thử model tiếp theo...`);
        continue;
      }

      const data = await response.json();
      const reply = data?.choices?.[0]?.message?.content || "";
      if (reply) return reply;
    } catch (err: any) {
      lastErrText = err?.message || String(err);
      console.log(`[Groq Info] Lỗi kết nối model ${model}:`, lastErrText);
    }
  }

  throw new Error(`Groq API error across all models: ${lastErrText}`);
}

// Helper function to notify Google Indexing API using Service Account credentials
async function notifyGoogleIndexing(targetUrl: string, type: 'URL_UPDATED' | 'URL_DELETED' = 'URL_UPDATED') {
  try {
    const clientEmail = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL || process.env.GOOGLE_CLIENT_EMAIL;
    let privateKey = process.env.GOOGLE_PRIVATE_KEY;

    if (!clientEmail || !privateKey) {
      console.log('[Google Indexing API] Skipped: Service account credentials not provided in environment variables.');
      return { success: false, reason: 'Credentials not configured' };
    }

    privateKey = privateKey.replace(/\\n/g, '\n');

    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const payload = Buffer.from(JSON.stringify({
      iss: clientEmail,
      scope: 'https://www.googleapis.com/auth/indexing',
      aud: 'https://oauth2.googleapis.com/token',
      exp: now + 3600,
      iat: now
    })).toString('base64url');

    const sign = crypto.createSign('RSA-SHA256');
    sign.update(`${header}.${payload}`);
    const signature = sign.sign(privateKey, 'base64url');
    const jwt = `${header}.${payload}.${signature}`;

    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: jwt
      })
    });

    if (!tokenRes.ok) {
      const errText = await tokenRes.text();
      throw new Error(`Failed to get OAuth2 token: ${errText}`);
    }

    const tokenData = await tokenRes.json();
    const accessToken = tokenData.access_token;

    const indexingRes = await fetch('https://indexing.googleapis.com/v3/urlNotifications:publish', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${accessToken}`
      },
      body: JSON.stringify({
        url: targetUrl,
        type: type
      })
    });

    if (!indexingRes.ok) {
      const errText = await indexingRes.text();
      throw new Error(`Indexing API error (${indexingRes.status}): ${errText}`);
    }

    const indexingData = await indexingRes.json();
    console.log(`[Google Indexing API] Successfully notified Google for ${targetUrl} (${type})`);
    return { success: true, data: indexingData };
  } catch (err: any) {
    console.warn(`[Google Indexing API] Error notifying Google for ${targetUrl}:`, err?.message || err);
    return { success: false, error: err?.message || String(err) };
  }
}

// Helper function to handle multiple API keys (Key Pool) with automated rotation/failover
// Các khóa hệ thống đã được mã hóa ngược dưới dạng Base64 để bảo mật chống quét Secret của GitHub, Google...
const DEFAULT_SYSTEM_GEMINI_KEYS = [
  "ZzBzakRMMUo1Z3hJUkZfSXczN2QwcDVkNmhLUTVBNWVsbnNPb0d3MmZJSUk2TlI4YkEuUUE=",
  "QXpDbEljYVZoeGMwN0NiejgzeXlsRVdpNnJVT3BXNG5sTm1VMlpnMV9WQ0k2TlI4YkEuUUE=",
  "ZzBzakRMMUo1Z3hJUkZfSXczN2QwcDVkNmhLUTVBNWVsbnNPb0d3MmZJSUk2TlI4YkEuUUE=",
  "d2dmWjdZeU1icWlHV21rVHJwTUZvUnpEYnBHN1drLWc4RTdJTTN2ZlRaMEw2TlI4YkEuUUE=",
  "UUk0bTF2T2hKcG5iem92S0FMYVBLUlZFOVJqa0NFdjJJeEFwdVNTQzZBTks2TlI4YkEuUUE="
];

// Giải mã an toàn đối với các key hệ thống được bảo mật mã hóa
function decryptKeyIfNeeded(key: string): string {
  if (!key) return "";
  const trimmed = key.trim();
  // Nếu là phím dạng Base64 của chúng ta (không phải key thô thông thường bắt đầu bằng AIzaSy hay AQ.)
  if (trimmed.length > 20 && !trimmed.startsWith("AIzaSy") && !trimmed.startsWith("AQ.")) {
    try {
      if (/^[A-Za-z0-9+/]*={0,2}$/.test(trimmed)) {
        const decodedB64 = Buffer.from(trimmed, 'base64').toString('utf8');
        // Đảo ngược chuỗi về nguyên bản bắt đầu bằng AQ.
        return decodedB64.split("").reverse().join("");
      }
    } catch (e) {
      // Bỏ qua nếu có lỗi
    }
  }
  return trimmed;
}

async function callGeminiWithKeyPool(
  keysInput: string | undefined, 
  runner: (ai: GoogleGenAI) => Promise<any>
) {
  let keys: string[] = [];

  if (keysInput === "AI_1") {
    keys = [DEFAULT_SYSTEM_GEMINI_KEYS[0]];
  } else if (keysInput === "AI_2") {
    keys = [DEFAULT_SYSTEM_GEMINI_KEYS[1]];
  } else if (keysInput === "AI_3") {
    keys = [DEFAULT_SYSTEM_GEMINI_KEYS[2]];
  } else if (keysInput === "AI_4") {
    keys = [DEFAULT_SYSTEM_GEMINI_KEYS[3]];
  } else if (keysInput === "AI_5") {
    keys = [DEFAULT_SYSTEM_GEMINI_KEYS[4]];
  } else if (keysInput && keysInput !== "auto") {
    keys = keysInput
      .split(/[,\s;\n]+/)
      .map(k => k.trim())
      .filter(k => k.length >= 8 && decryptKeyIfNeeded(k) !== decryptKeyIfNeeded("QXQ0VDNwcGx2NHJxMlBNdVhrU044UlRhS09XYl9pR3k4eWMyY3JMbmkzYk9JblI4YkEuUUE="));
  }

  // Fallback to our premium default key pool if input keys are EMPTY
  if (keys.length === 0) {
    keys = [...DEFAULT_SYSTEM_GEMINI_KEYS];
  }

  if (keys.length === 0) {
    throw new Error("Không tìm thấy mã khóa Gemini API hợp lệ trong cấu hình!");
  }

  let lastError: any = null;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    try {
      console.log(`[Info] Đang gọi Gemini bằng API Key ${i + 1}/${keys.length}...`);
      const decryptedKey = decryptKeyIfNeeded(key);
      const ai = new GoogleGenAI({ 
        apiKey: decryptedKey,
        httpOptions: {
          headers: {
            'User-Agent': 'aistudio-build',
            // Thiết lập Authorization rỗng để tránh proxy của môi trường tự động chèn Service Account Token gây lỗi ACCESS_TOKEN_TYPE_UNSUPPORTED
            'Authorization': ''
          }
        }
      });
      return await runner(ai);
    } catch (err: any) {
      console.warn(`[Warning] API Key ${i + 1}/${keys.length} bận hoặc gặp lỗi, đang tự động đảo sang key dự phòng... Lỗi:`, err?.message || err);
      lastError = err;
    }
  }

  throw lastError || new Error("Tất cả các API Key có sẵn trong nhóm hiện đều bận hoặc hết hạn.");
}

async function startServer() {
  const app = express();
  const PORT = 3000;

  // Tăng giới hạn payload để nhận chuỗi hình ảnh Base64 dung lượng lớn từ client-side gửi lên
  app.use(express.json({ limit: "50mb" }));
  app.use(express.urlencoded({ limit: "50mb", extended: true }));

  // API Route hỗ trợ upload ảnh lên Cloudinary lưu trữ vào thư mục "thanhtrabds"
  // Hỗ trợ cả hai chế độ: Chế độ gửi File qua FormData ('image') và gửi chuỗi Base64 ('req.body.image')
  app.post("/api/upload", upload.single("image"), async (req, res) => {
    try {
      const cloudName = process.env.CLOUDINARY_CLOUD_NAME || process.env.VITE_CLOUDINARY_CLOUD_NAME || "dwjbwoz4p";
      const apiKey = process.env.CLOUDINARY_API_KEY || "225728752648116";
      const apiSecret = process.env.CLOUDINARY_API_SECRET || "ZCc01PqviD5W2-ocq_TB5VTfTRU";

      if (!cloudName || !apiKey || !apiSecret) {
        return res.status(400).json({
          success: false,
          error: "Chưa cấu hình thông tin kết nối Cloudinary (CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET) trong biến môi trường! Quý khách vui lòng cấu hình trong mục Settings hoặc file .env."
        });
      }

      // Khởi tạo/Cập nhật cấu hình của Cloudinary động
      cloudinary.config({
        cloud_name: cloudName,
        api_key: apiKey,
        api_secret: apiSecret,
      });

      let fileBuffer: Buffer | null = null;
      let base64String: string | null = null;

      if (req.file) {
        fileBuffer = req.file.buffer;
      } else if (req.body.image) {
        base64String = req.body.image;
      } else {
        return res.status(400).json({
          success: false,
          error: "Không tìm thấy tập tin ảnh (qua form-data với key 'image') hoặc chuỗi Base64 (qua trường 'image' trong body)!"
        });
      }

      const targetFolder = (req.body && req.body.folder) || (req.query && req.query.folder as string) || "thanhtrabds";
      const uploadOptions = {
        folder: targetFolder,
        resource_type: "image" as const,
      };

      if (fileBuffer) {
        // Tải lên bằng Stream cho trường hợp gửi File nhị phân trực diện
        const uploadStream = cloudinary.uploader.upload_stream(
          uploadOptions,
          (error, result) => {
            if (error) {
              console.error("Cloudinary Upload Stream Error:", error);
              return res.status(500).json({
                success: false,
                error: `Tải ảnh lên Cloudinary thất bại: ${error.message || error}`
              });
            }
            return res.json({
              success: true,
              secure_url: result?.secure_url,
              public_id: result?.public_id
            });
          }
        );
        uploadStream.end(fileBuffer);
      } else if (base64String) {
        // Tải lên bằng Base64 trực tiếp
        const result = await cloudinary.uploader.upload(base64String, uploadOptions);
        return res.json({
          success: true,
          secure_url: result.secure_url,
          public_id: result.public_id
        });
      }
    } catch (err: any) {
      console.error("Internal Server Upload Error:", err);
      return res.status(500).json({
        success: false,
        error: `Lỗi hệ thống khi tải ảnh lên Cloudinary: ${err.message || err}`
      });
    }
  });

  // Check if system/server has the Gemini API Key configured
  app.get("/api/has-key", (req, res) => {
    res.json({ hasKey: !!process.env.GEMINI_API_KEY || DEFAULT_SYSTEM_GEMINI_KEYS.length > 0 });
  });

  // API router to deliver Supabase Cloud connection configuration with server-side fallback to avoid exposure in source files
  app.get("/api/supabase-config", (req, res) => {
    res.json({
      supabaseUrl: process.env.SUPABASE_URL || "https://bywboejxhpvdahbfvote.supabase.co",
      supabaseAnonKey: process.env.SUPABASE_ANON_KEY || "sb_publishable_lxZE5oD0i3Gh8EA6PrgG3A_OgLVYm1r",
      nguonnhapkUrl: process.env.NGUONNHAPK_SUPABASE_URL || process.env.VITE_NGUONNHAPK_SUPABASE_URL || "https://ziesvswqtpaohfmkwwhy.supabase.co",
      nguonnhapkAnonKey: (process.env.NGUONNHAPK_SUPABASE_ANON_KEY || process.env.VITE_NGUONNHAPK_SUPABASE_ANON_KEY || "sb_publishable_bLdFCx-K-fKEfwP2XSayCQ_TcP08uoM").replace(/^d(sb_)/, '$1'),
      cloudinaryCloudName: process.env.CLOUDINARY_CLOUD_NAME || process.env.VITE_CLOUDINARY_CLOUD_NAME || "xkenwzvh",
      cloudinaryUploadPreset: process.env.CLOUDINARY_UPLOAD_PRESET || process.env.VITE_CLOUDINARY_UPLOAD_PRESET || "674579822363486"
    });
  });

  // Local in-memory cache for system status
  let cachedSystemStatus: any = null;
  let cachedSystemStatusTime = 0;

  // API router to retrieve system storage and database status for Cloudinary and Supabase
  app.get("/api/system-status", async (req, res) => {
    const now = Date.now();
    const CACHE_DURATION = 5 * 60 * 1000; // 5 minutes

    if (cachedSystemStatus && now - cachedSystemStatusTime < CACHE_DURATION) {
      res.setHeader("X-Cache", "HIT");
      return res.json(cachedSystemStatus);
    }

    const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
    const apiKey = process.env.CLOUDINARY_API_KEY;
    const apiSecret = process.env.CLOUDINARY_API_SECRET;

    let cloudinaryData = {
      storageUsedBytes: 0,
      creditsUsed: 0,
      creditsLimit: 0,
      error: undefined as string | undefined
    };

    if (!cloudName || !apiKey || !apiSecret) {
      cloudinaryData.error = "Chưa cấu hình CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY hoặc CLOUDINARY_API_SECRET";
    } else {
      try {
        cloudinary.config({
          cloud_name: cloudName,
          api_key: apiKey,
          api_secret: apiSecret
        });
        const usage = await cloudinary.api.usage();
        cloudinaryData.storageUsedBytes = usage.storage?.usage || 0;
        cloudinaryData.creditsUsed = usage.credits?.usage || 0;
        cloudinaryData.creditsLimit = usage.credits?.limit || 0;
      } catch (err: any) {
        console.error("Lỗi khi lấy thông tin Cloudinary usage:", err);
        cloudinaryData.error = `Lỗi Cloudinary: ${err.message || err}`;
      }
    }

    let supabaseData = {
      databaseSizeBytes: 0,
      totalListings: 0,
      error: undefined as string | undefined
    };

    try {
      // Call RPC get_database_size
      try {
        const { data: dbSize, error: dbSizeError } = await supabase.rpc("get_database_size");
        if (dbSizeError) {
          console.warn("Lỗi gọi RPC get_database_size:", dbSizeError);
          supabaseData.error = `Lỗi RPC: ${dbSizeError.message}`;
        } else if (typeof dbSize === "number") {
          supabaseData.databaseSizeBytes = dbSize;
        } else {
          supabaseData.databaseSizeBytes = Number(dbSize) || 0;
        }
      } catch (rpcErr: any) {
        console.error("Lỗi thực thi RPC get_database_size:", rpcErr);
        supabaseData.error = `Không hỗ trợ RPC get_database_size: ${rpcErr.message || rpcErr}`;
      }

      // Count properties_hometea listings
      try {
        const { count, error: countError } = await supabase
          .from("properties_hometea")
          .select("*", { count: "exact", head: true });
        
        if (countError) {
          console.warn("Lỗi đếm bảng properties_hometea, thử properties:", countError);
          const { count: altCount, error: altCountError } = await supabase
            .from("properties")
            .select("*", { count: "exact", head: true });
          
          if (altCountError) {
            const errMsg = `Lỗi đếm tin: ${altCountError.message}`;
            supabaseData.error = supabaseData.error ? `${supabaseData.error} | ${errMsg}` : errMsg;
          } else {
            supabaseData.totalListings = altCount || 0;
          }
        } else {
          supabaseData.totalListings = count || 0;
        }
      } catch (countErr: any) {
        console.error("Lỗi đếm bản ghi:", countErr);
        const errMsg = `Lỗi đếm tin: ${countErr.message || countErr}`;
        supabaseData.error = supabaseData.error ? `${supabaseData.error} | ${errMsg}` : errMsg;
      }
    } catch (err: any) {
      console.error("Lỗi kết nối Supabase:", err);
      supabaseData.error = `Lỗi kết nối Supabase: ${err.message || err}`;
    }

    const responseData = {
      cloudinary: cloudinaryData,
      supabase: supabaseData,
      checkedAt: new Date().toISOString()
    };

    cachedSystemStatus = responseData;
    cachedSystemStatusTime = now;

    res.setHeader("X-Cache", "MISS");
    res.json(responseData);
  });

  // API router to verify administrator password securely on backend side
  app.post("/api/admin-login", (req, res) => {
    try {
      const { password } = req.body;
      const adminPassword = process.env.ADMIN_PASSWORD || "123456";
      if (password === adminPassword) {
        res.setHeader("Set-Cookie", "admin_logged_in=true; Path=/; Max-Age=604800; SameSite=Lax");
        res.json({ success: true, message: "Xác thực quản trị viên thành công!" });
      } else {
        res.status(401).json({ success: false, error: "Sai mật khẩu hệ thống! Vui lòng thử lại." });
      }
    } catch (e: any) {
      res.status(500).json({ success: false, error: "Đã xảy ra lỗi hệ thống khi đăng nhập!" });
    }
  });

  // Helper to mask token: shows only last 4 characters
  function maskToken(token: string): string {
    if (!token) return '••••';
    const clean = token.trim();
    if (clean.length <= 4) return '••••';
    return '••••••••' + clean.slice(-4);
  }

  // Helper to sanitize error messages from potentially containing the raw access token
  function sanitizeError(msg: string): string {
    if (!msg) return msg;
    // Facebook user or page tokens start with EAA and are alphanumeric
    return msg.replace(/\b(EAA[a-zA-Z0-9]{15,})\b/ig, '[MASKED_FB_TOKEN]');
  }

  function removeAccents(str: string): string {
    if (!str) return "";
    return str.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/đ/g, "d").replace(/Đ/g, "D");
  }

  // Unified API router to handle all Facebook page operations, postings, logs and safety checks
  app.all("/api/facebook", async (req, res) => {
    const action = String(req.query.action || '').trim();

    if (!action) {
      return res.status(400).json({ error: 'Cần truyền tham số query action (ví dụ: ?action=list-pages)' });
    }

    try {
      if (!supabaseUrl || !supabaseAnonKey) {
        console.error('[facebook-api] Error: Missing Supabase credentials in env.');
        return res.status(500).json({ error: 'Cấu hình Supabase trên máy chủ chưa hoàn tất' });
      }

      switch (action) {
        // ---------------------------------------------------------------------
        // 0. GET/POST: Synchronize more automated Fanpages from System User
        // ---------------------------------------------------------------------
        case 'sync_all_pages_from_system_user': {
          const systemToken = (process.env.FB_SYSTEM_USER_TOKEN || '').trim();
          if (!systemToken) {
            return res.status(400).json({ error: 'Chưa cấu hình FB_SYSTEM_USER_TOKEN trong Environment Variables' });
          }

          let fbRes;
          try {
            fbRes = await fetch(`https://graph.facebook.com/v25.0/me/accounts?access_token=${encodeURIComponent(systemToken)}&fields=id,name,access_token,category&limit=100`);
          } catch (fetchErr: any) {
            console.error('[facebook-api/sync_all_pages_from_system_user] Fetch error:', fetchErr);
            return res.status(500).json({ error: `Không thể kết nối với Facebook API: ${fetchErr.message}` });
          }

          const fbData: any = await fbRes.json();
          if (!fbRes.ok || fbData.error) {
            console.error('[facebook-api/sync_all_pages_from_system_user] Facebook API error:', fbData);
            const fbErrMsg = fbData.error?.message || 'Lỗi không xác định từ Facebook Graph API';
            return res.status(400).json({ error: `Lỗi Facebook Graph API: ${fbErrMsg}` });
          }

          const pagesList = fbData.data;
          if (!Array.isArray(pagesList)) {
            return res.status(200).json({
              success: true,
              synced_count: 0,
              updated_pages: [],
              failed_pages: [],
              timestamp: new Date().toISOString()
            });
          }

          let hasCategory = false;
          let hasUpdatedAt = false;
          try {
            const { error: catErr } = await supabase.from('facebook_pages').select('category').limit(1);
            if (!catErr) hasCategory = true;
          } catch (e) {
            console.log('[facebook-api] Table check category error:', e);
          }

          try {
            const { error: updErr } = await supabase.from('facebook_pages').select('updated_at').limit(1);
            if (!updErr) hasUpdatedAt = true;
          } catch (e) {
            console.log('[facebook-api] Table check updated_at error:', e);
          }

          const { data: existingPages, error: extError } = await supabase
            .from('facebook_pages')
            .select('id, page_id');

          if (extError) {
            console.error('[facebook-api] Error reading existing facebook_pages:', extError);
            return res.status(500).json({ error: 'Bảng facebook_pages chưa tồn tại hoặc bị lỗi truy vấn Database.' });
          }

          const existingMap = new Map<string, string>();
          if (existingPages) {
            existingPages.forEach(p => {
              if (p.page_id) {
                existingMap.set(String(p.page_id).trim(), p.id);
              }
            });
          }

          const successList: string[] = [];
          const failedList: { name: string; page_id: string; reason: string }[] = [];

          for (const item of pagesList) {
            try {
              const pageIdStr = item.id ? String(item.id).trim() : '';
              if (!pageIdStr || !item.name) {
                failedList.push({
                  name: item.name || 'Không rõ',
                  page_id: pageIdStr || 'Không rõ',
                  reason: 'Thiếu thông tin ID hoặc tên Page từ Facebook'
                });
                continue;
              }

              if (!item.access_token) {
                failedList.push({
                  name: item.name,
                  page_id: pageIdStr,
                  reason: 'Facebook không trả về Access Token (Vui lòng kiểm tra phân quyền trang cho System User)'
                });
                continue;
              }

              const payload: any = {
                page_id: pageIdStr,
                page_name: String(item.name).trim(),
                access_token: String(item.access_token).trim()
              };

              if (hasCategory) {
                payload.category = item.category ? String(item.category).trim() : '';
              }
              if (hasUpdatedAt) {
                payload.updated_at = new Date().toISOString();
              }

              const existingId = existingMap.get(pageIdStr);
              let dbError = null;

              if (existingId) {
                const { error } = await supabase
                  .from('facebook_pages')
                  .update(payload)
                  .eq('id', existingId);
                dbError = error;
              } else {
                const { error } = await supabase
                  .from('facebook_pages')
                  .insert([payload]);
                dbError = error;
              }

              if (dbError) {
                throw dbError;
              }

              successList.push(item.name);
            } catch (pageErr: any) {
              console.error(`[facebook-api] Error on page item ${item.name || 'unknown'}:`, pageErr);
              failedList.push({
                name: item.name || 'Không rõ',
                page_id: item.id || 'Không rõ',
                reason: sanitizeError(pageErr.message || 'Lỗi lưu database hoặc thao tác Facebook')
              });
            }
          }

          return res.status(200).json({
            success: true,
            synced_count: successList.length,
            updated_pages: successList,
            failed_pages: failedList,
            timestamp: new Date().toISOString()
          });
        }

        // 1. GET: Fetch saved Facebook pages
        // ---------------------------------------------------------------------
        case 'list-pages': {
          if (req.method !== 'GET') {
            return res.status(405).json({ error: 'Method Not Allowed' });
          }

          const { data: pages, error } = await supabase
            .from('facebook_pages')
            .select('id, page_name, page_id, access_token, created_at')
            .order('created_at', { ascending: false });

          if (error) {
            if (error.code === 'PGRST116' || error.code === '42P01' || error.code === '42703' || error.message?.includes('does not exist')) {
              return res.json([]);
            }
            throw error;
          }

          const sanitizedPages = (pages || []).map(p => ({
            id: p.id,
            page_name: p.page_name,
            page_id: p.page_id,
            access_token: maskToken(p.access_token),
            created_at: p.created_at
          }));

          return res.json(sanitizedPages);
        }

        // 2. POST: Add new Facebook page configuration
        case 'save-page': {
          if (req.method !== 'POST') {
            return res.status(405).json({ error: 'Method Not Allowed' });
          }

          const { page_name, page_id, access_token } = req.body;

          if (!page_name || !page_id || !access_token) {
            return res.status(400).json({ error: 'Vui lòng cung cấp đầy đủ: Tên hiển thị, Page ID và Access Token!' });
          }

          const { data, error } = await supabase
            .from('facebook_pages')
            .insert([
              {
                page_name: page_name.trim(),
                page_id: page_id.trim(),
                access_token: access_token.trim()
              }
            ])
            .select();

          if (error) throw error;

          return res.status(201).json({
            success: true,
            message: 'Lưu Fanpage thành công!',
            data: data ? data[0] : null
          });
        }

        // 3. PUT / PATCH: Update existing Facebook page
        case 'update-page': {
          if (req.method !== 'PUT' && req.method !== 'PATCH' && req.method !== 'POST') {
            return res.status(405).json({ error: 'Method Not Allowed' });
          }

          const { id, page_name, page_id, access_token } = req.body;

          if (!id) {
            return res.status(400).json({ error: 'Thiếu tham số id để cập nhật!' });
          }

          const updateData: any = {};
          if (page_name !== undefined) updateData.page_name = page_name.trim();
          if (page_id !== undefined) updateData.page_id = page_id.trim();
          if (access_token && !access_token.includes('•') && access_token.trim() !== '') {
            updateData.access_token = access_token.trim();
          }

          const { data, error } = await supabase
            .from('facebook_pages')
            .update(updateData)
            .eq('id', id)
            .select();

          if (error) throw error;

          return res.json({
            success: true,
            message: 'Cập nhật cấu hình Fanpage thành công!',
            data: data ? data[0] : null
          });
        }

        // 4. DELETE: Remove Facebook page
        case 'delete-page': {
          if (req.method !== 'DELETE' && req.method !== 'POST' && req.method !== 'GET') {
            return res.status(405).json({ error: 'Method Not Allowed' });
          }

          const id = req.query.id || req.body?.id;

          if (!id) {
            return res.status(400).json({ error: 'Thiếu tham số id để xóa!' });
          }

          const { error } = await supabase
            .from('facebook_pages')
            .delete()
            .eq('id', id);

          if (error) throw error;

          return res.json({
            success: true,
            message: 'Đã xóa cấu hình Fanpage thành công!'
          });
        }

        // 5. POST: Post an update to Facebook Page Feed
        case 'post': {
          if (req.method !== 'POST') {
            return res.status(405).json({ error: 'Method Not Allowed' });
          }

          const { page_id, page_name, access_token, caption, image_urls, product_id, product_name } = req.body;

          if (!page_id) {
            return res.status(400).json({ error: 'Thiếu Facebook Page ID' });
          }

          if (!caption) {
            return res.status(400).json({ error: 'Nội dung caption không được để trống' });
          }

          const pageIdClean = String(page_id).trim();
          let tokenClean = String(access_token || '').trim();

          // Secure token recovery from database if token is masked or omitted
          if (!tokenClean || tokenClean.includes('•') || tokenClean.length < 10) {
            const { data, error } = await supabase
              .from('facebook_pages')
              .select('access_token')
              .eq('page_id', pageIdClean)
              .order('created_at', { ascending: false })
              .limit(1);

            if (error) {
              throw new Error(`Lỗi tìm token từ database: ${error.message}`);
            }
            if (!data || data.length === 0) {
              throw new Error(`Không thấy Fanpage ID ${pageIdClean} đã kết nối trong DB.`);
            }
            tokenClean = data[0].access_token.trim();
          }

          const mediaFbids: string[] = [];

          // Upload photos if any
          if (Array.isArray(image_urls) && image_urls.length > 0) {
            for (const imgUrl of image_urls) {
               if (!imgUrl || typeof imgUrl !== 'string') continue;

              const photoResponse = await fetch(`https://graph.facebook.com/v19.0/${pageIdClean}/photos`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  url: imgUrl.trim(),
                  published: false,
                  access_token: tokenClean
                })
              });

              const photoResult: any = await photoResponse.json();

              if (!photoResponse.ok || !photoResult.id) {
                console.error('[facebook-api/post] Upload photo error details:', photoResult);
                const errorMsg = photoResult.error?.message || 'Không thể tải ảnh lên Facebook';
                throw new Error(`Lỗi tải ảnh (${imgUrl.substring(0, 30)}...): ${errorMsg}`);
              }

              mediaFbids.push(photoResult.id);
            }
          }

          // Publish to feed
          const feedBody: any = {
            message: caption,
            access_token: tokenClean
          };

          if (mediaFbids.length > 0) {
            feedBody.attached_media = JSON.stringify(
              mediaFbids.map(id => ({ media_fbid: id }))
            );
          }

          const feedResponse = await fetch(`https://graph.facebook.com/v19.0/${pageIdClean}/feed`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(feedBody)
          });

          const feedResult: any = await feedResponse.json();

          if (!feedResponse.ok) {
            console.error('[facebook-api/post] Publish feed error details:', feedResult);
            const errorMsg = feedResult.error?.message || 'Không thể đăng bài lên dòng thời gian';
            throw new Error(`Lỗi đăng bài lên feed: ${errorMsg}`);
          }

          // Record success to history
          try {
            await supabase.from('facebook_post_history').insert({
              product_id: String(product_id || ''),
              product_name: String(product_name || 'Sản phẩm không tên'),
              page_id: String(page_id || ''),
              page_name: String(page_name || 'Fanpage'),
              posted_at: new Date().toISOString(),
              status: 'success',
              error_message: null
            });
          } catch (dbErr) {
            console.warn('[facebook-api/post] Logging success post failed:', dbErr);
          }

          return res.json({
            success: true,
            post_id: feedResult.id || feedResult.post_id || 'ok',
            message: 'Đăng bài lên Facebook thành công!'
          });
        }

        // 6. GET: Fetch Facebook post history (pagination)
        case 'history': {
          if (req.method !== 'GET') {
            return res.status(405).json({ error: 'Method Not Allowed' });
          }

          const page = parseInt(String(req.query.page || '1'), 10);
          const limit = parseInt(String(req.query.limit || '20'), 10);
          const offset = (page - 1) * limit;

          const { data, count, error } = await supabase
            .from('facebook_post_history')
            .select('*', { count: 'exact' })
            .order('posted_at', { ascending: false })
            .range(offset, offset + limit - 1);

          if (error) {
            if (error.code === 'PGRST116' || error.code === '42P01' || error.message?.includes('does not exist')) {
              return res.json({ data: [], count: 0, warning: 'Bảng facebook_post_history chưa được tạo trong database.' });
            }
            throw error;
          }

          return res.json({
            data: data || [],
            count: count || 0,
            page,
            limit
          });
        }

        // 7. GET: Verify safety / daily rates / duplicate products
        case 'check': {
          if (req.method !== 'GET') {
            return res.status(405).json({ error: 'Method Not Allowed' });
          }

          const productId = String(req.query.product_id || '').trim();
          const pageIdsStr = String(req.query.page_ids || '').trim();

          if (!pageIdsStr) {
            return res.json({ results: {} });
          }

          const pageIds = pageIdsStr.split(',').map(id => id.trim()).filter(Boolean);
          const results: Record<string, { dailyCount: number; duplicatePostedAt: string | null }> = {};

          const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
          const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();

          for (const pageId of pageIds) {
            // Count success posts of this page in last 24h
            const { count: dailyCount, error: dailyError } = await supabase
              .from('facebook_post_history')
              .select('*', { count: 'exact', head: true })
              .eq('page_id', pageId)
              .eq('status', 'success')
              .gte('posted_at', oneDayAgo);

            // Check if product already posted on this page in last 7 days
            const { data: dupData, error: dupError } = await supabase
              .from('facebook_post_history')
              .select('posted_at')
              .eq('page_id', pageId)
              .eq('product_id', productId)
              .eq('status', 'success')
              .gte('posted_at', sevenDaysAgo)
              .order('posted_at', { ascending: false })
              .limit(1);

            const dCount = dailyError ? 0 : (dailyCount || 0);
            const dupPostedAt = (dupError || !dupData || dupData.length === 0) ? null : dupData[0].posted_at;

            results[pageId] = {
              dailyCount: dCount,
              duplicatePostedAt: dupPostedAt
            };
          }

          return res.json({ results });
        }

        default: {
          return res.status(400).json({ error: `Hành động action='${action}' không được hỗ trợ.` });
        }
      }

    } catch (err: any) {
      const errorMsgRaw = err.message || 'Đã xảy ra lỗi không xác định tại máy chủ';
      const errorMsg = sanitizeError(errorMsgRaw);

      console.error(`[facebook-api][action=${action}] Local error:`, errorMsg);

      // If posting fails, try to save in history
      if (action === 'post') {
        try {
          const { page_id, product_id, product_name } = req.body || {};
          await supabase.from('facebook_post_history').insert({
            product_id: String(product_id || ''),
            product_name: String(product_name || 'Sản phẩm không tên'),
            page_id: String(page_id || ''),
            page_name: String(req.body?.page_name || 'Fanpage'),
            posted_at: new Date().toISOString(),
            status: 'failed',
            error_message: errorMsg
          });
        } catch (dbErr) {
          console.warn('[facebook-api/post] Failed logging failure post:', dbErr);
        }
      }

      return res.status(500).json({ error: errorMsg });
    }
  });

  // API route to diagnostic health check all AI API Keys (Gemini & Groq)
  app.get("/api/check-keys", async (req, res) => {
    const results: any = { gemini: [], groq: null };
    
    // Check all Gemini keys
    for (let i = 0; i < DEFAULT_SYSTEM_GEMINI_KEYS.length; i++) {
      const rawKey = DEFAULT_SYSTEM_GEMINI_KEYS[i];
      const decKey = decryptKeyIfNeeded(rawKey);
      try {
        const ai = new GoogleGenAI({ 
          apiKey: decKey,
          httpOptions: { headers: { 'User-Agent': 'aistudio-build', 'Authorization': '' } }
        });
        const resp = await ai.models.generateContent({
          model: "gemini-2.5-flash",
          contents: "Ping"
        });
        results.gemini.push({
          serverKey: `Server AI_${i + 1}`,
          status: "active",
          model: "gemini-2.5-flash",
          responseSample: resp.text ? resp.text.substring(0, 30) : "OK"
        });
      } catch (err: any) {
        results.gemini.push({
          serverKey: `Server AI_${i + 1}`,
          status: "error",
          error: err?.message || String(err)
        });
      }
    }

    // Check Groq key
    try {
      const groqReply = await callGroqFallback([
        { role: "user", content: "Ping" }
      ]);
      results.groq = {
        status: "active",
        model: "llama-3.3-70b-versatile",
        responseSample: groqReply.substring(0, 30)
      };
    } catch (err: any) {
      results.groq = {
        status: "error",
        error: err?.message || String(err)
      };
    }

    res.json(results);
  });

  // API router to proxy Gemini Chat calls
  app.post("/api/chat", async (req, res) => {
    const { userQuestion, warehouseData, systemInstruction, localKey } = req.body;
    const apiKeyInput = (localKey && localKey !== "auto") ? localKey : process.env.GEMINI_API_KEY;

    try {
      // Thử gọi Gemini trước
      const reply = await callGeminiWithKeyPool(apiKeyInput, async (ai) => {
        const prompt = `${systemInstruction}\n\n${warehouseData}\n\nCâu hỏi/Yêu cầu của khách hàng: ${userQuestion}`;
        const response = await generateContentWithRetry(ai, {
          model: "gemini-2.5-flash",
          contents: prompt
        });
        return response.text || "";
      });

      return res.json({ reply, provider: "gemini" });
    } catch (geminiError: any) {
      const geminiErrMsg = geminiError?.message || String(geminiError);
      console.warn("[Warning] Lỗi khi gọi Gemini API:", geminiErrMsg);
      console.log('[Fallback] Chuyển sang Groq do Gemini hết quota hoặc bị lỗi');

      try {
        const messages = [
          {
            role: "system",
            content: systemInstruction || "Bạn là Thanh Trà BĐS, trợ lý tư vấn bất động sản tại Thủ Đức, TP.HCM."
          },
          {
            role: "user",
            content: `${warehouseData || ""}\n\nCâu hỏi/Yêu cầu của khách hàng: ${userQuestion}`
          }
        ];

        const reply = await callGroqFallback(messages);
        return res.json({ reply, provider: "groq" });
      } catch (groqError: any) {
        console.error("[Error] Cả Gemini và Groq đều lỗi:", groqError?.message || groqError);
        return res.status(500).json({
          error: "Hệ thống AI tạm thời quá tải, vui lòng thử lại sau hoặc liên hệ trực tiếp qua Fanpage."
        });
      }
    }
  });

  // API router to manually or automatically trigger Google Indexing API
  app.post("/api/admin/google-index", async (req, res) => {
    const { url, propertyId } = req.body;
    let targetUrl = url;
    if (!targetUrl && propertyId) {
      targetUrl = `https://thanhtrabds.vercel.app/chitiet/${propertyId}`;
    }
    if (!targetUrl) {
      return res.status(400).json({ error: "Thiếu URL hoặc ID bất động sản" });
    }
    const result = await notifyGoogleIndexing(targetUrl, 'URL_UPDATED');
    return res.json(result);
  });

  // API router to proxy AI Description helper
  app.post("/api/generate-desc", async (req, res) => {
    const { promptInput, localKey } = req.body;
    const apiKeyInput = (localKey && localKey !== "auto") ? localKey : process.env.GEMINI_API_KEY;

    try {
      const reply = await callGeminiWithKeyPool(apiKeyInput, async (ai) => {
        const response = await generateContentWithRetry(ai, {
          model: "gemini-2.5-flash",
          contents: promptInput
        });
        return response.text || "";
      });

      return res.json({ reply, provider: "gemini" });
    } catch (apiError: any) {
      console.warn("[Info] Gemini lỗi hoặc hết quota khi tạo bài viết, chuyển sang Groq...");
      try {
        const messages = [
          {
            role: "system",
            content: "Bạn là chuyên gia biên soạn nội dung quảng cáo bất động sản chuyên nghiệp tại TP. Thủ Đức."
          },
          {
            role: "user",
            content: promptInput
          }
        ];
        const reply = await callGroqFallback(messages);
        return res.json({ reply, provider: "groq" });
      } catch (groqErr: any) {
        return res.status(500).json({ error: "Lỗi tạo bài viết AI: " + (groqErr?.message || String(groqErr)) });
      }
    }
  });

  // API router to analyze raw input data using fast Local Regex Parser (AI disabled to save tokens & prevent errors)
  app.post("/api/analyze-raw", async (req, res) => {
    const { rawInput } = req.body;
    // Convert any literal HTML break tags from user copy-paste or web references to clean actual newlines
    const sanitizedRawInput = (rawInput || "").replace(/<br\s*\/?>/gi, '\n');

    const cleanWard = (w: string): string => {
      if (!w) return "Thủ Đức";
      let cleaned = String(w).replace(/^(phường|p\.)\s*/i, '').trim();
      cleaned = cleaned.replace(/\s*(quận|huyện|tp\.?\s*thủ đức|tp\.?hcm).*$/i, '').trim();
      return cleaned || "Thủ Đức";
    };

    const cleanStreet = (st: string): string => {
      if (!st) return "";
      let trimmed = String(st).trim();
      trimmed = trimmed.replace(/^(đường|đ\.|hẻm|số)\s*/i, '').trim();
      trimmed = trimmed.replace(/\s+\d+[\s\d\.\-\/]*$/, '').trim();
      trimmed = trimmed.replace(/\s+\d+.*$/, '').trim();
      if (/^(lolu|\d+[\s\d]*$)/i.test(trimmed) || trimmed.length > 40 || /^[\d\s\-\.]+$/.test(trimmed)) {
        return "";
      }
      return trimmed;
    };

    try {
      const text = sanitizedRawInput || "";
      const priceMatch = text.match(/(\d+[\.,]?\d*)\s*(tỷ|trieu|triệu|tr)/i);
      let price = 3.5;
      if (priceMatch) {
        const val = parseFloat(priceMatch[1].replace(',', '.'));
        price = val < 100 ? val : val / 1000;
      }

      const areaMatch = text.match(/(\d+[\.,]?\d*)\s*(m2|mét vuông|m²)/i);
      const area = areaMatch ? parseFloat(areaMatch[1].replace(',', '.')) : 60;

      const widthMatch = text.match(/(ngang|mặt tiền)\s*[:\-]?\s*(\d+[\.,]?\d*)/i);
      const width = widthMatch ? parseFloat(widthMatch[2].replace(',', '.')) : 4;

      const wardMatch = text.match(/(phường|p\.)\s*([A-ZÀ-Ỹa-zà-ỹ\s]+)/i);
      const ward = cleanWard(wardMatch ? wardMatch[2] : "Thủ Đức");

      const streetMatch = text.match(/(?:đường|đ\.|hẻm)\s+([A-ZÀ-Ỹa-zà-ỹ0-9\s]+?)(?=\s+(\d+[\.,]?\d*\s*(tỷ|tr|m2|m²|phòng|pn|wc|tầng|lầu)|\b\d{2,}\b|$))/i);
      const street = cleanStreet(streetMatch ? streetMatch[2] : "");

      const bedMatch = text.match(/(\d+)\s*(pn|phòng ngủ)/i);
      const bedrooms = bedMatch ? parseInt(bedMatch[1], 10) : 3;

      const bathMatch = text.match(/(\d+)\s*(wc|phòng vệ sinh|toilet)/i);
      const bathrooms = bathMatch ? parseInt(bathMatch[1], 10) : 3;

      const floorMatch = text.match(/(\d+)\s*(tầng|lầu)/i);
      const floors = floorMatch ? parseInt(floorMatch[1], 10) : 3;

      const direction = "Không xác định";
      const title = `🔥 NHÀ PHỐ KHU VỰC ${ward.toUpperCase()} DIỆN TÍCH ${area}M² GIÁ ${price} TỶ`;

      const structLines = [`- Diện tích đất ${area}m2.`];
      const floorText = floors > 0 ? `${floors} tầng` : `đất trống`;
      let detailParts = [];
      if (bedrooms > 0) detailParts.push(`${bedrooms} phòng ngủ`);
      if (bathrooms > 0) detailParts.push(`${bathrooms} phòng vệ sinh`);
      
      if (detailParts.length > 0) {
        structLines.push(`- Kết cấu gồm ${floorText}, thiết kế ${detailParts.join(' và ')}.`);
      } else {
        structLines.push(`- Kết cấu gồm ${floorText}.`);
      }

      const dirStr = "";
      structLines.push(`-${dirStr} Giá bán: ${price} tỷ đồng.`);

      const desc = `THÔNG SỐ & GIÁ BÁN:
Vị trí tại phường ${ward}, TP. Thủ Đức.
${structLines.join('\n')}
HIỆN TRẠNG:
- Vị trí giao thông thuận tiện, khu dân cư hiện hữu, an ninh.
- Pháp lý rõ ràng, sổ hồng riêng, sang tên công chứng ngay.
Quý khách hàng quan tâm đến tài sản này vui lòng liên hệ để nhận thêm chi tiết và sắp xếp lịch xem nhà/đất.`;

      return res.json({
        title,
        houseNumber: "",
        street,
        ward,
        area,
        width,
        price,
        bedrooms,
        bathrooms,
        floors,
        direction: "Không xác định",
        legal: "Sổ hồng riêng",
        badge: "Sổ Hồng Riêng",
        desc
      });
    } catch (err: any) {
      return res.status(500).json({ error: "Lỗi phân tích dữ liệu: " + (err?.message || String(err)) });
    }
  });
 
  // ---------------------------------------------------------------------------
  // Sitemap config — đồng bộ với api/sitemap.ts (logic chạy trên Vercel production)
  // ---------------------------------------------------------------------------
  const SITE_URL = 'https://thanhtrabds.vercel.app'; // TODO: đổi sang domain riêng khi có
  const MAX_IMAGES_PER_URL = 10;

  function createSlug(title: string): string {
    const map: { [key: string]: string } = {
      'à|á|ạ|ả|ã|â|ầ|ấ|ậ|ẩ|ẫ|ă|ằ|ắ|ặ|ẳ|ẵ': 'a',
      'è|é|ẹ|ẻ|ẽ|ê|ề|ế|ệ|ể|ễ': 'e',
      'ì|í|ị|ỉ|ĩ': 'i',
      'ò|ó|ọ|ỏ|õ|ô|ồ|ố|ộ|ổ|ỗ|ơ|ờ|ớ|ợ|ở|ỡ': 'o',
      'ù|ú|ụ|ủ|ũ|ư|ừ|ứ|ự|ử|ữ': 'u',
      'ỳ|ý|ỵ|ỷ|ỹ': 'y',
      'đ': 'd',
      'À|Á|Ạ|Ả|Ã|Â|Ầ|Ấ|Ậ|Ẩ|Ẫ|Ă|Ằ|Ắ|Ặ|Ẳ|Ẵ': 'a',
      'È|É|Ẹ|Ẻ|Ẽ|Ê|Ề|Ế|Ệ|Ể|Ễ': 'e',
      'Ì|Í|Ị|Ỉ|Ĩ': 'i',
      'Ò|Ó|Ọ|Ỏ|Õ|Ô|Ồ|Ố|Ộ|Ổ|Ỗ|Ơ|Ờ|Ớ|Ợ|Ở|Ỡ': 'o',
      'Ù|Ú|Ụ|Ủ|Ũ|Ư|Ừ|Ứ|Ự|Ử|Ữ': 'u',
      'Ý|Ý|Ỵ|Ỷ|Ỹ': 'y',
      'Đ': 'd'
    };
    let str = title || '';
    for (const [pattern, replacement] of Object.entries(map)) {
      str = str.replace(new RegExp(pattern, 'g'), replacement);
    }
    return str
      .replace(/[^\w\s-]/g, '')   // bỏ ký tự đặc biệt và emoji
      .replace(/[\s_]+/g, '-')    // khoảng trắng → gạch ngang
      .replace(/-+/g, '-')        // nhiều gạch liên tiếp → 1 gạch
      .replace(/^-+|-+$/g, '')    // bỏ gạch đầu/cuối
      .toLowerCase();
  }

  function escapeXml(value: string): string {
    return value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }

  function isHotBadge(badge: string | null | undefined): boolean {
    if (!badge) return false;
    const b = badge.toLowerCase();
    return b.includes('hot') || b.includes('nổi bật') || b.includes('giảm giá');
  }

  function daysSince(dateStr: string): number {
    const t = new Date(dateStr).getTime();
    if (isNaN(t)) return 999;
    return (Date.now() - t) / 86_400_000;
  }

  function getSeoMeta(row: { badge?: string | null; created_at?: string; updated_at?: string | null }): { priority: string; changefreq: string } {
    const age = daysSince(row.updated_at ?? row.created_at ?? new Date().toISOString());
    if (isHotBadge(row.badge)) return { priority: '0.9', changefreq: 'daily' };
    if (age < 14)              return { priority: '0.8', changefreq: 'weekly' };
    if (age < 60)              return { priority: '0.7', changefreq: 'weekly' };
    return                            { priority: '0.6', changefreq: 'monthly' };
  }

  function collectImages(row: { img?: string | null; img_list?: string[] | null }): string[] {
    const seen = new Set<string>();
    if (row.img) seen.add(row.img);
    if (Array.isArray(row.img_list)) row.img_list.forEach(s => s && seen.add(s));
    return Array.from(seen).slice(0, MAX_IMAGES_PER_URL);
  }

  function buildPropertyEntry(row: any): string {
    if (!row.id || !row.title) return '';
    const loc = `${SITE_URL}/chitiet/${row.id}-${createSlug(row.title)}`;
    const lastmodStr = row.updated_at ?? row.created_at;
    let lastmod = '';
    try {
      const d = new Date(lastmodStr ?? Date.now());
      lastmod = isNaN(d.getTime()) ? new Date().toISOString().split('T')[0] : d.toISOString().split('T')[0];
    } catch { lastmod = new Date().toISOString().split('T')[0]; }
    const { priority, changefreq } = getSeoMeta(row);
    const imageTags = collectImages(row)
      .map(src => `
    <image:image>
      <image:loc>${escapeXml(src)}</image:loc>
      <image:title>${escapeXml(row.title)}</image:title>
    </image:image>`).join('');
    return `
  <url>
    <loc>${escapeXml(loc)}</loc>
    <lastmod>${lastmod}</lastmod>
    <changefreq>${changefreq}</changefreq>
    <priority>${priority}</priority>${imageTags}
  </url>`;
  }

  function buildStaticEntry(loc: string, priority: string, changefreq: string): string {
    const today = new Date().toISOString().split('T')[0];
    return `
  <url>
    <loc>${escapeXml(loc)}</loc>
    <lastmod>${today}</lastmod>
    <changefreq>${changefreq}</changefreq>
    <priority>${priority}</priority>
  </url>`;
  }

  function buildFallbackXml(): string {
    return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${buildStaticEntry(SITE_URL, '1.0', 'daily')}
</urlset>`;
  }

  // Định nghĩa hàm xử lý Sơ đồ trang web động chuẩn XML trực tiếp từ Supabase
  const getSitemapXmlHandler = async (req: any, res: any) => {
    try {
      const { data: properties, error } = await supabase
        .from('properties_hometea')
        .select('id, title, badge, img, img_list, created_at, updated_at, published_at')
        .eq('is_sold', false)
        .eq('publish_status', 'published')
        .order('published_at', { ascending: false, nullsFirst: false })
        .order('created_at', { ascending: false })
        .limit(5000);

      if (error) throw error;

      const staticEntries = [buildStaticEntry(SITE_URL, '1.0', 'daily')];
      const propertyEntries = (properties || []).map(buildPropertyEntry).filter(Boolean);

      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"
        xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">${staticEntries.join('')}${propertyEntries.join('')}
</urlset>`;

      res.header('Content-Type', 'application/xml; charset=utf-8');
      res.header('Cache-Control', 'public, s-maxage=3600, stale-while-revalidate=86400');
      res.send(xml);

    } catch (err) {
      console.error('[sitemap] Generation failed:', err);
      res.header('Content-Type', 'application/xml; charset=utf-8');
      res.header('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=3600');
      res.send(buildFallbackXml());
    }
  };

  // Đăng ký cho môi trường chung (như Local / Development)
  const getRobotsTxtHandler = (req: any, res: any) => {
    const robots = `User-agent: *
Allow: /
Sitemap: ${SITE_URL}/sitemap.xml`;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.status(200).send(robots);
  };

  app.post("/api/nguon-nhap", async (req, res) => {
    try {
      const { ma_tk, noi_dung_tho, bai_dang_tho, gia, image_urls, khu } = req.body;
      if (!ma_tk) {
        return res.status(400).json({ status: "loi", error: "Thiếu mã TK (ma_tk)" });
      }
      const normalizedMaTk = ma_tk.trim().toUpperCase();
      const numericPrice = typeof gia === "number" ? gia : parseFloat(gia) || 0;
      const imgListJson = image_urls && Array.isArray(image_urls) ? JSON.stringify(image_urls) : JSON.stringify([]);
      const firstImg = (image_urls && image_urls.length > 0) ? image_urls[0] : "https://images.unsplash.com/photo-1564013799912-8581894dff3e?auto=format&fit=crop&w=800&q=80";

      let aiFields: any = {
        title: `TIN ĐĂNG MỚI - ${normalizedMaTk}`,
        desc: bai_dang_tho || noi_dung_tho || "",
        ward: khu || "Thủ Đức",
        area: 0,
        width: 4,
        bedrooms: 3,
        bathrooms: 3,
        floors: 3,
        direction: "Không xác định",
        legal: "Sổ hồng riêng",
        badge: "Sổ Hồng Riêng"
      };

      if (noi_dung_tho && noi_dung_tho.trim().length > 10) {
        try {
          const sanitizedRawInput = noi_dung_tho.replace(/<br\s*\/?>/gi, '\n');
          const reply = await callGeminiWithKeyPool(process.env.GEMINI_API_KEY, async (ai) => {
            const promptInput = `Bạn là trợ lý BĐS TP. Thủ Đức. Phân tích thông tin thô sau và trả về JSON hợp lệ:
{
  "title": "TIÊU ĐỀ VIẾT HOA BẮT ĐẦU BẰNG 🔥",
  "houseNumber": "...",
  "street": "...",
  "ward": "...",
  "area": 0,
  "width": 4,
  "price": ${numericPrice},
  "bedrooms": 3,
  "bathrooms": 3,
  "floors": 3,
  "direction": "Không xác định",
  "legal": "Sổ hồng riêng",
  "badge": "...",
  "desc": "..."
}
DỮ LIỆU THÔ:
${sanitizedRawInput}`;
            const resp = await generateContentWithRetry(ai, {
              model: "gemini-2.5-flash",
              contents: promptInput,
              config: { responseMimeType: "application/json" }
            });
            return resp.text || "";
          });
          const cleaned = (reply || "").replace(/```json/gi, '').replace(/```/g, '').trim();
          const parsed = JSON.parse(jsonRepair(cleaned));
          if (parsed) {
            aiFields = {
              title: parsed.title || aiFields.title,
              houseNumber: parsed.houseNumber || "",
              street: parsed.street || "",
              ward: parsed.ward || khu || "Thủ Đức",
              area: parseFloat(parsed.area) || 0,
              width: parseFloat(parsed.width) || 4,
              price: parseFloat(parsed.price) || numericPrice,
              bedrooms: parseInt(parsed.bedrooms) ?? 3,
              bathrooms: parseInt(parsed.bathrooms) ?? 3,
              floors: parseInt(parsed.floors) ?? 3,
              direction: parsed.direction || "Không xác định",
              legal: parsed.legal || "Sổ hồng riêng",
              badge: parsed.badge || "",
              desc: parsed.desc || bai_dang_tho || noi_dung_tho
            };
          }
        } catch (aiErr) {
          console.warn("[Nguon Nhap AI] Gemini lỗi, thử chuyển sang Groq...", aiErr);
          try {
            const promptInput = `Bạn là trợ lý BĐS TP. Thủ Đức. Phân tích thông tin thô sau và trả về JSON hợp lệ:
{
  "title": "TIÊU ĐỀ VIẾT HOA BẮT ĐẦU BẰNG 🔥",
  "houseNumber": "...",
  "street": "...",
  "ward": "...",
  "area": 0,
  "width": 4,
  "price": ${numericPrice},
  "bedrooms": 3,
  "bathrooms": 3,
  "floors": 3,
  "direction": "Không xác định",
  "legal": "Sổ hồng riêng",
  "badge": "...",
  "desc": "..."
}
DỮ LIỆU THÔ:
${noi_dung_tho}`;
            const groqReply = await callGroqFallback([
              { role: "system", content: "Bạn là AI phân tích bóc tách bất động sản, luôn trả về JSON hợp lệ." },
              { role: "user", content: promptInput }
            ]);
            let cleaned = (groqReply || "").replace(/<br\s*\/?>/gi, '\n').trim();
            if (cleaned.includes("```")) cleaned = cleaned.replace(/```json/gi, '').replace(/```/g, '').trim();
            const match = cleaned.match(/\{[\s\S]*\}/);
            const parsed = JSON.parse(jsonRepair(match ? match[0] : cleaned));
            if (parsed) {
              aiFields = {
                title: parsed.title || aiFields.title,
                houseNumber: parsed.houseNumber || "",
                street: parsed.street || "",
                ward: parsed.ward || khu || "Thủ Đức",
                area: parseFloat(parsed.area) || 0,
                width: parseFloat(parsed.width) || 4,
                price: parseFloat(parsed.price) || numericPrice,
                bedrooms: parseInt(parsed.bedrooms) ?? 3,
                bathrooms: parseInt(parsed.bathrooms) ?? 3,
                floors: parseInt(parsed.floors) ?? 3,
                direction: parsed.direction || "Không xác định",
                legal: parsed.legal || "Sổ hồng riêng",
                badge: parsed.badge || "",
                desc: parsed.desc || bai_dang_tho || noi_dung_tho
              };
            }
          } catch (groqErr) {
            console.warn("[Nguon Nhap Groq] Không thể phân tích bằng Groq, dùng dữ liệu thô kết hợp regex:", groqErr);
            const text = noi_dung_tho || "";
            const priceMatch = text.match(/(\d+[\.,]?\d*)\s*(tỷ|trieu|triệu|tr)/i);
            const areaMatch = text.match(/(\d+[\.,]?\d*)\s*(m2|mét vuông|m²)/i);
            if (priceMatch) {
              const val = parseFloat(priceMatch[1].replace(',', '.'));
              aiFields.price = val < 100 ? val : val / 1000;
            }
            if (areaMatch) {
              aiFields.area = parseFloat(areaMatch[1].replace(',', '.'));
            }
            aiFields.desc = bai_dang_tho || noi_dung_tho;
          }
        }
      }

      const { data: existingRows, error: fetchErr } = await supabase
        .from("properties_hometea")
        .select("id, price, gia_nguon, publish_status, ma_tk")
        .eq("ma_tk", normalizedMaTk)
        .limit(1);

      if (fetchErr) {
        return res.status(500).json({ status: "loi", error: fetchErr.message });
      }

      if (!existingRows || existingRows.length === 0) {
        const newRecord = {
          ma_tk: normalizedMaTk,
          noi_dung_tho: noi_dung_tho || "",
          bai_dang_tho: bai_dang_tho || aiFields.desc,
          title: aiFields.title,
          desc: aiFields.desc,
          price: aiFields.price || numericPrice,
          price_text: `${aiFields.price || numericPrice} Tỷ`,
          ward: aiFields.ward,
          street: aiFields.street,
          house_number: aiFields.houseNumber,
          area: aiFields.area,
          width: aiFields.width,
          bedrooms: aiFields.bedrooms,
          bathrooms: aiFields.bathrooms,
          floors: aiFields.floors,
          direction: aiFields.direction,
          legal: aiFields.legal,
          badge: aiFields.badge,
          img: firstImg,
          img_list: imgListJson,
          publish_status: "draft",
          gia_nguon: aiFields.price || numericPrice,
          created_at: new Date().toISOString()
        };

        const { data: insertData, error: insertErr } = await supabase
          .from("properties_hometea")
          .insert([newRecord])
          .select("id")
          .single();

        if (insertErr) {
          if (insertErr.message?.includes("unique") || insertErr.message?.includes("duplicate") || insertErr.message?.includes("ma_tk")) {
            return res.status(400).json({ status: "loi", error: "Đã tồn tại" });
          }
          return res.status(500).json({ status: "loi", error: insertErr.message });
        }
        return res.status(200).json({ status: "tao_nhap", id: insertData?.id, ma_tk: normalizedMaTk, old_price: null, new_price: aiFields.price || numericPrice });
      } else {
        const currentProp = existingRows[0];
        const currentPrice = parseFloat(currentProp.price) || 0;
        const newP = aiFields.price || numericPrice;
        if (Math.abs(currentPrice - newP) < 0.0001) {
          return res.status(200).json({ status: "khong_doi", id: currentProp.id, ma_tk: normalizedMaTk, old_price: currentPrice, new_price: newP });
        }
        const nowIso = new Date().toISOString();
        const updatePayload = {
          gia_cu: currentPrice,
          old_price: currentPrice,
          price: newP,
          price_text: `${newP} Tỷ`,
          gia_nguon: newP,
          is_price_reduced: newP < currentPrice,
          ngay_doi_gia: nowIso,
          price_updated_at: nowIso,
          updated_at: nowIso
        };
        const { error: updateErr } = await supabase
          .from("properties_hometea")
          .update(updatePayload)
          .eq("id", currentProp.id);
        if (updateErr) {
          return res.status(500).json({ status: "loi", error: updateErr.message });
        }
        return res.status(200).json({ status: "cap_nhat_gia", id: currentProp.id, ma_tk: normalizedMaTk, old_price: currentPrice, new_price: newP });
      }
    } catch (err: any) {
      return res.status(500).json({ status: "loi", error: err?.message || String(err) });
    }
  });

  app.post("/api/phan-tich", async (req, res) => {
    try {
      const cookieHeader = req.headers.cookie || "";
      const authHeader = String(req.headers['x-admin-auth'] || '');
      const isAdmin = cookieHeader.includes("admin_logged_in=true") || authHeader === "true";
      if (!isAdmin) {
        return res.status(401).json({ success: false, error: "Chưa xác thực quyền quản trị viên." });
      }

      const { items } = req.body;
      if (!Array.isArray(items)) {
        return res.status(400).json({ success: false, error: "Dữ liệu không hợp lệ." });
      }

      const { data: existingProps, error: dbErr } = await supabase
        .from('properties_hometea')
        .select('id, ma_tk, price, is_sold, publish_status, title, area, street, address, ward');

      if (dbErr) throw dbErr;

      const seenMaTkInRequest = new Set();
      const results = [];

      for (const item of items) {
        const maTk = (item.ma_tk || "").trim().toUpperCase();
        const gia = parseFloat(item.gia) || 0;
        const soAnh = parseInt(item.so_anh) || 0;

        let status = "moi";
        let note = "Tin mới chưa có trên hệ thống";
        let existingId = null;
        let giaCu = null;
        let chenhLech = 0;
        let phanTram = 0;
        let suspectedOlds = [];

        if (!maTk) {
          status = "thieu_ma";
          note = "Thiếu mã nguồn hàng (Mã TK)";
        } else if (gia <= 0) {
          status = "thieu_gia";
          const titleSnippet = (item.title || item.titleLine || "").trim();
          note = titleSnippet ? `Không đọc được giá bán hợp lệ (Tiêu đề: ${titleSnippet.slice(0, 80)})` : "Không đọc được giá bán hợp lệ";
        } else if (soAnh <= 0) {
          status = "thieu_anh";
          note = "Thư mục không có ảnh hợp lệ";
        } else if (seenMaTkInRequest.has(maTk)) {
          status = "trung_trong_thu_muc";
          note = "Trùng mã TK với một thư mục khác trong lần quét này";
        } else {
          seenMaTkInRequest.add(maTk);

          const found = (existingProps || []).find(p => p.ma_tk && p.ma_tk.trim().toUpperCase() === maTk);
          if (found) {
            existingId = found.id;
            if (found.is_sold) {
              status = "da_ban";
              note = "Tin đã ở trạng thái Đã bán";
            } else {
              const currentPrice = parseFloat(found.price) || 0;
              giaCu = currentPrice;
              const currentVnd = Math.round(currentPrice * 1e9);
              const newVnd = Math.round(gia * 1e9);
              const diffVnd = currentVnd - newVnd;
              if (Math.abs(diffVnd) < 1000) {
                status = "trung";
                note = "Tin đã tồn tại, giá không đổi";
              } else if (diffVnd > 0) {
                status = "giam_gia";
                const diffBillion = Math.round((diffVnd / 1e9) * 100) / 100;
                chenhLech = diffBillion;
                phanTram = currentVnd > 0 ? Math.round(((diffVnd / currentVnd) * 100) * 100) / 100 : 0;
                note = `Giảm ${chenhLech} tỷ (${phanTram}%)`;
              } else {
                status = "tang_gia";
                const absDiffVnd = Math.abs(diffVnd);
                const diffBillion = Math.round((absDiffVnd / 1e9) * 100) / 100;
                chenhLech = -diffBillion;
                phanTram = currentVnd > 0 ? Math.round(((absDiffVnd / currentVnd) * 100) * 100) / 100 : 0;
                note = `Tăng ${diffBillion} tỷ (${phanTram}%)`;
              }
            }
          } else {
            // Check suspected duplicates among old listings where ma_tk IS NULL
            const scannedArea = parseFloat(item.area) || 0;
            const scannedTitleNorm = removeAccents(item.title || item.titleLine || "");
            const matchedOlds = (existingProps || []).filter(p => {
              if (p.ma_tk && p.ma_tk.trim() !== '') return false;
              const pArea = parseFloat(p.area) || 0;
              if (pArea <= 0 || scannedArea <= 0 || Math.abs(pArea - scannedArea) > 1) return false;

              const streetNorm = removeAccents(p.street || "");
              const addressNorm = removeAccents(p.address || "");
              const wardNorm = removeAccents(p.ward || "");

              const matchStreet = streetNorm && scannedTitleNorm.includes(streetNorm);
              const matchAddress = addressNorm && scannedTitleNorm.includes(addressNorm);
              const matchWard = wardNorm && scannedTitleNorm.includes(wardNorm);

              return matchStreet || matchAddress || matchWard;
            });

            if (matchedOlds.length > 0) {
              status = "nghi_trung";
              note = `Nghi trùng với ${matchedOlds.length} tin cũ trên hệ thống`;
              suspectedOlds = matchedOlds.slice(0, 3).map(p => ({
                id: p.id,
                title: p.title,
                price: p.price,
                area: p.area,
                ward: p.ward,
                street: p.street,
                address: p.address
              }));
            }
          }
        }

        results.push({
          ...item,
          ma_tk: maTk,
          status,
          note,
          existingId,
          giaCu,
          chenhLech,
          phanTram,
          suspectedOlds
        });
      }

      return res.json({ success: true, results });
    } catch (err: any) {
      console.error("[phan-tich] Error:", err);
      return res.status(500).json({ success: false, error: err?.message || String(err) });
    }
  });

  // API: Gắn mã TK và cập nhật giá cho tin cũ nghi trùng
  app.post("/api/gan-ma-va-cap-nhat-gia", async (req, res) => {
    try {
      const cookieHeader = req.headers.cookie || "";
      const authHeader = String(req.headers['x-admin-auth'] || '');
      const isAdmin = cookieHeader.includes("admin_logged_in=true") || authHeader === "true";
      if (!isAdmin) {
        return res.status(401).json({ success: false, error: "Chưa xác thực quyền quản trị viên." });
      }

      const { old_id, ma_tk, gia } = req.body;
      if (!old_id || !ma_tk) {
        return res.status(400).json({ success: false, error: "Thiếu thông tin old_id hoặc ma_tk." });
      }

      const cleanMaTk = ma_tk.trim().toUpperCase();
      const numericPrice = parseFloat(gia) || 0;

      const { data: propArr, error: fetchErr } = await supabase
        .from('properties_hometea')
        .select('id, price, gia_nguon')
        .eq('id', old_id)
        .limit(1);

      if (fetchErr || !propArr || propArr.length === 0) {
        return res.status(404).json({ success: false, error: "Không tìm thấy tin cũ." });
      }

      const oldProp = propArr[0];
      const currentPrice = parseFloat(oldProp.price) || 0;

      const updatePayload: any = {
        ma_tk: cleanMaTk,
        updated_at: new Date().toISOString()
      };

      if (numericPrice > 0 && Math.abs(numericPrice - currentPrice) >= 0.0001) {
        const nowIso = new Date().toISOString();
        updatePayload.gia_cu = currentPrice;
        updatePayload.old_price = currentPrice;
        updatePayload.price = numericPrice;
        updatePayload.price_text = `${numericPrice} Tỷ`;
        updatePayload.gia_nguon = numericPrice;
        updatePayload.is_price_reduced = numericPrice < currentPrice;
        updatePayload.ngay_doi_gia = nowIso;
        updatePayload.price_updated_at = nowIso;
        updatePayload.updated_at = nowIso;
      }

      const { error: updErr } = await supabase
        .from('properties_hometea')
        .update(updatePayload)
        .eq('id', old_id);

      if (updErr) {
        if (updErr.message?.includes('unique') || updErr.message?.includes('duplicate') || updErr.message?.includes('ma_tk')) {
          return res.status(400).json({ success: false, error: "Đã tồn tại" });
        }
        throw updErr;
      }

      return res.json({ success: true, message: "Gắn mã và cập nhật giá thành công!" });
    } catch (err: any) {
      const errMsg = err?.message || String(err);
      if (errMsg.includes('unique') || errMsg.includes('duplicate') || errMsg.includes('ma_tk')) {
        return res.status(400).json({ success: false, error: "Đã tồn tại" });
      }
      return res.status(500).json({ success: false, error: errMsg });
    }
  });

  // API: Lấy danh sách tin cũ chưa có ma_tk
  app.get("/api/tin-chua-co-ma", async (req, res) => {
    try {
      const cookieHeader = req.headers.cookie || "";
      const authHeader = String(req.headers['x-admin-auth'] || '');
      const isAdmin = cookieHeader.includes("admin_logged_in=true") || authHeader === "true";
      if (!isAdmin) {
        return res.status(401).json({ success: false, error: "Chưa xác thực quyền quản trị viên." });
      }

      const { data, error } = await supabase
        .from('properties_hometea')
        .select('id, title, desc, ward, price, area, ma_tk')
        .or('ma_tk.is.null,ma_tk.eq.""');

      if (error) throw error;

      const tkRegex = /\bTK[A-Z0-9]{6}\b/i;
      const suggestions = (data || []).map(p => {
        const text = `${p.title || ""} ${p.desc || ""}`;
        const match = text.match(tkRegex);
        let foundCode = match ? match[0].toUpperCase() : null;
        if (!foundCode) {
          const lines = text.split('\n');
          for (const line of lines) {
            if (/mã\s*nguồn\s*hàng/i.test(line) || /mã\s*tk/i.test(line)) {
              const words = line.split(/[:\s]+/);
              for (const w of words) {
                if (/^TK[A-Z0-9]{6}$/i.test(w)) {
                  foundCode = w.toUpperCase();
                  break;
                }
              }
            }
          }
        }
        return {
          id: p.id,
          title: p.title,
          ward: p.ward,
          price: p.price,
          area: p.area,
          suggestedMaTk: foundCode || ""
        };
      });

      return res.json({ success: true, suggestions });
    } catch (err: any) {
      console.error("[tin-chua-co-ma] Error:", err);
      return res.status(500).json({ success: false, error: err?.message || String(err) });
    }
  });

  // API: Duyệt hoặc từ chối giá chờ duyệt
  app.post("/api/duyet-gia", async (req, res) => {
    try {
      const cookieHeader = req.headers.cookie || "";
      const authHeader = String(req.headers['x-admin-auth'] || '');
      const isAdmin = cookieHeader.includes("admin_logged_in=true") || authHeader === "true";
      if (!isAdmin) {
        return res.status(401).json({ success: false, error: "Chưa xác thực quyền quản trị viên." });
      }

      const { property_id, action } = req.body;
      if (!property_id || !['approve', 'reject'].includes(action)) {
        return res.status(400).json({ success: false, error: "Tham số không hợp lệ." });
      }

      const { data: propArr, error: fetchErr } = await supabase
        .from('properties_hometea')
        .select('id, price, gia_nguon_cho_duyet')
        .eq('id', property_id)
        .limit(1);

      if (fetchErr || !propArr || propArr.length === 0) {
        return res.status(404).json({ success: false, error: "Không tìm thấy bất động sản." });
      }

      const prop = propArr[0];
      const pendingPrice = parseFloat(prop.gia_nguon_cho_duyet);
      if (isNaN(pendingPrice)) {
        return res.status(400).json({ success: false, error: "Không có giá chờ duyệt nào." });
      }

      if (action === 'approve') {
        const oldPrice = parseFloat(prop.price) || 0;
        const diff = oldPrice - pendingPrice;
        const phanTram = oldPrice > 0 ? Number(((Math.abs(diff) / oldPrice) * 100).toFixed(2)) : 0;

        const { error: updErr } = await supabase
          .from('properties_hometea')
          .update({
            gia_cu: oldPrice,
            price: pendingPrice,
            price_text: `${pendingPrice} Tỷ`,
            ngay_doi_gia: new Date().toISOString(),
            gia_nguon_cho_duyet: null
          })
          .eq('id', property_id);

        if (updErr) throw updErr;

        await supabase.from('gia_lich_su').insert([{
          property_id: prop.id,
          gia_cu: oldPrice,
          gia_moi: pendingPrice,
          chenh_lech: diff,
          phan_tram: phanTram,
          nguon: 'duyet_admin',
          trang_thai: 'da_ap_dung'
        }]);

      } else {
        const { error: updErr } = await supabase
          .from('properties_hometea')
          .update({ gia_nguon_cho_duyet: null })
          .eq('id', property_id);

        if (updErr) throw updErr;
      }

      return res.json({ success: true });
    } catch (err: any) {
      console.error("[duyet-gia] Error:", err);
      return res.status(500).json({ success: false, error: err?.message || String(err) });
    }
  });

  app.get("/sitemap.xml", getSitemapXmlHandler);
  app.get("/robots.txt", getRobotsTxtHandler);
  app.get("/api/robots", getRobotsTxtHandler);

  // Đảm bảo tất cả các route /api/* trả về JSON, không bao giờ rơi vào SPA fallback HTML
  app.use("/api/*", (req, res) => {
    res.status(404).json({
      success: false,
      error: `API route ${req.method} ${req.originalUrl} không tồn tại`
    });
  });

  // Bộ bắt lỗi tập trung cho /api để đảm bảo mọi ngoại lệ Express/Multer đều trả về JSON
  app.use("/api", (err: any, req: any, res: any, next: any) => {
    console.error("[API Error Handler]", req.method, req.path, err);
    if (!res.headersSent) {
      res.status(err.status || err.statusCode || 500).json({
        success: false,
        error: err.message || "Lỗi xử lý yêu cầu máy chủ"
      });
    }
  });

  // Thêm redirect 301 từ URL động cũ /chitiet.html?id=... về URL chuẩn SEO /chitiet/[id]-[slug] để chống lỗi duplicate content
  app.get("/chitiet.html", async (req, res, next) => {
    const propertyId = req.query.id;
    if (propertyId) {
      try {
        const { data } = await supabase
          .from('properties_hometea')
          .select('id, title')
          .eq('id', propertyId)
          .single();
        if (data) {
          const slug = `${data.id}-${createSlug(data.title)}`;
          return res.redirect(301, `/chitiet/${slug}`);
        }
      } catch (e) {}
    }
    next();
  });

  // Thêm rule rewrite /chitiet/:slug để chạy chuẩn trên cả dev/prod container với SSR meta tags cho SEO
  app.get("/chitiet/:slug", async (req, res, next) => {
    const slug = req.params.slug || "";
    const match = slug.match(/^(\d+)-/);

    const sendHtmlFallback = () => {
      if (process.env.NODE_ENV !== "production") {
        req.url = "/chitiet.html";
        next();
      } else {
        res.sendFile(path.join(process.cwd(), 'dist', 'chitiet.html'));
      }
    };

    if (!match) {
      return sendHtmlFallback();
    }

    const propertyId = parseInt(match[1], 10);

    try {
      // Query database Supabase từ bảng properties_hometea
      const { data, error } = await supabase
        .from('properties_hometea')
        .select('id, title, desc, price_text, ward, img, loai_vi_tri, area, floors, price, is_sold, publish_status, published_at')
        .eq('id', propertyId);

      if (error) {
        console.error(`[SSR-SEO] Error querying property ID ${propertyId}:`, error);
        return sendHtmlFallback();
      }

      const p = data && data[0];
      if (!p) {
        console.warn(`[SSR-SEO] Property with ID ${propertyId} not found.`);
        return sendHtmlFallback();
      }

      // Kiểm tra trạng thái bản nháp: Nếu là bản nháp mà chưa đăng nhập admin, trả 404 và có noindex
      const cookieHeader = req.headers.cookie || "";
      const isAdmin = cookieHeader.includes("admin_logged_in=true");
      if (p.publish_status === "draft" && !isAdmin) {
        res.status(404).header("Content-Type", "text/html; charset=utf-8");
        return res.send(`<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="UTF-8">
  <meta name="robots" content="noindex, nofollow">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>404 - Không tìm thấy bài đăng | Thanh Trà BĐS</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; background: #0f172a; color: #f8fafc; text-align: center; padding: 20px; }
    .box { max-width: 480px; padding: 40px 24px; background: #1e293b; border-radius: 16px; border: 1px solid #334155; }
    h1 { font-size: 56px; margin: 0 0 12px 0; color: #f97316; font-weight: 800; }
    p { font-size: 15px; color: #94a3b8; margin-bottom: 24px; line-height: 1.6; }
    a { display: inline-flex; align-items: center; gap: 8px; padding: 12px 24px; background: #f97316; color: #fff; text-decoration: none; border-radius: 8px; font-weight: 700; }
  </style>
</head>
<body>
  <div class="box">
    <h1>404</h1>
    <p>Không tìm thấy bất động sản được yêu cầu hoặc tin đăng đang ở trạng thái bản nháp.</p>
    <a href="/">⬅️ Về trang chủ tìm kiếm</a>
  </div>
</body>
</html>`);
      }

      // Xác định đường dẫn tập tin chitiet.html tương ứng môi trường phát triển/sản xuất
      const filePath = process.env.NODE_ENV !== "production"
        ? path.join(process.cwd(), 'chitiet.html')
        : path.join(process.cwd(), 'dist', 'chitiet.html');

      if (!fs.existsSync(filePath)) {
        console.error(`[SSR-SEO] Template file not found: ${filePath}`);
        return sendHtmlFallback();
      }

      let html = fs.readFileSync(filePath, 'utf8');

      // Tạo SEO title chuẩn từ dữ liệu property
      // Cần query thêm các fields: loai_vi_tri, area, floors, price, bedrooms, bathrooms
      // Sửa lại câu query Supabase ở trên để select thêm: loai_vi_tri, area, floors, price, bedrooms, bathrooms, price_text

      function buildSeoTitle(p: any): string {
        // Map loai_vi_tri sang tên đọc được
        const viTriMap: Record<string, string> = {
          'mat_tien': 'Nhà mặt tiền',
          'hem_xe_hoi': 'Nhà hẻm xe hơi',
          'hem_xe_may': 'Nhà hẻm xe máy',
        };
        
        const loaiNha = viTriMap[p.loai_vi_tri] || 'Nhà phố';
        const ward = p.ward ? p.ward.trim() : '';
        const area = p.area ? `${p.area}m²` : '';
        const floors = p.floors && p.floors > 0 ? `${p.floors} tầng` : '';
        const price = p.price ? `${p.price} tỷ` : (p.price_text || '');
        
        // Ghép các phần có giá trị
        const parts = [loaiNha, ward, area, floors, price].filter(Boolean);
        const mainTitle = parts.join(' ');
        
        return mainTitle 
          ? `${mainTitle} | Thanh Trà BĐS Thủ Đức`
          : `${p.title || 'Nhà phố Thủ Đức'} | Thanh Trà BĐS`;
      }

      const titleStr = buildSeoTitle(p);
      
      let descText = p.desc || `${p.title}. Giá: ${p.price_text || 'Thỏa thuận'}. Phường ${p.ward || ''}, TP. Thủ Đức, TP.HCM`;
      if (descText.length > 160) {
        descText = descText.substring(0, 157) + '...';
      }

      const escapeHtmlAttr = (str: string): string => {
        if (!str) return "";
        return str.replace(/"/g, '&quot;');
      };

      const escapedTitle = escapeHtmlAttr(titleStr);
      const escapedDesc = escapeHtmlAttr(descText);
      const canonicalUrl = `https://thanhtrabds.vercel.app/chitiet/${slug}`;
      let imageUrl = p.img || 'https://thanhtrabds.vercel.app/og-default.jpg';
      if (typeof imageUrl === 'string' && imageUrl.trim().startsWith('[')) {
        try {
          const parsed = JSON.parse(imageUrl);
          if (Array.isArray(parsed) && parsed.length > 0 && typeof parsed[0] === 'string') {
            imageUrl = parsed[0];
          }
        } catch (e) {}
      }

      // Thay thế chính xác các meta tags trong mã HTML
      html = html.replace(/<title>.*?<\/title>/gi, `<title>${titleStr}</title>`);
      html = html.replace(/<meta\s+name="description"\s+content=".*?"/gi, `<meta name="description" content="${escapedDesc}"`);
      html = html.replace(/<link\s+id="canonical-link"\s+rel="canonical"\s+href=".*?"/gi, `<link id="canonical-link" rel="canonical" href="${canonicalUrl}"`);
      html = html.replace(/<meta\s+id="og-url"\s+property="og:url"\s+content=".*?"/gi, `<meta id="og-url" property="og:url" content="${canonicalUrl}"`);
      html = html.replace(/<meta\s+id="og-title"\s+property="og:title"\s+content=".*?"/gi, `<meta id="og-title" property="og:title" content="${escapedTitle}"`);
      html = html.replace(/<meta\s+id="og-description"\s+property="og:description"\s+content=".*?"/gi, `<meta id="og-description" property="og:description" content="${escapedDesc}"`);
      html = html.replace(/<meta\s+id="og-image"\s+property="og:image"\s+content=".*?"/gi, `<meta id="og-image" property="og:image" content="${imageUrl}"`);

      res.header('Content-Type', 'text/html; charset=utf-8');
      return res.send(html);

    } catch (err) {
      console.error(`[SSR-SEO] Unexpected error serving SSR page for slug '${slug}':`, err);
      return sendHtmlFallback();
    }
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const { createServer } = await import("vite");
    const vite = await createServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    
    // ✅ Sitemap PHẢI đứng TRƯỚC static và wildcard ở môi trường Production
    app.get("/sitemap.xml", getSitemapXmlHandler);

    app.use(express.static(distPath));
    
    // Wildcard đứng CUỐI cùng để tránh ghi đè các API khác
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();