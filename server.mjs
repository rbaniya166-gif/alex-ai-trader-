import express from 'express';
import 'dotenv/config';
import Biquote from 'biquote';
import axios from 'axios';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.use(express.json());
app.use(express.static(__dirname));

const bq = new Biquote();

// --- CACHE SYSTEM ---
let cachedCalendar = [];
let lastCalendarFetch = 0;
const CACHE_TIME = 15 * 60 * 1000; // 15 minutes

let cachedNews = [];
let lastNewsFetch = 0;

// --- GLOBAL ERROR HANDLERS ---
process.on('uncaughtException', (err) => { console.log('Caught exception:', err.message); });
process.on('unhandledRejection', (reason) => { console.log('Unhandled Rejection:', reason); });

// --- HELPER: LIVE TICK SIMULATION ---
async function getLiveTick(symbol) {
    try {
        const tick = await bq.tick(symbol);
        let price = tick.mid || 100;
        let change = tick.dayDiffPercent || 0;
        const jitter = (Math.random() - 0.5) * (price * 0.0002);
        return { price: price + jitter, change: change + (jitter > 0 ? 0.01 : -0.01) };
    } catch (e) { return { price: 100.00, change: 0.00 }; }
}

// 1. MARKET DATA
app.get('/api/market-data', async (req, res) => {
    try {
        const assets = ["XAUUSD", "XAGUSD", "USOIL", "USDJPY", "US500"];
        const data = {};
        for (const symbol of assets) { data[symbol] = await getLiveTick(symbol); }
        res.json(data);
    } catch (error) { res.status(500).json({ error: "Failed" }); }
});

// 2. CHART DATA
app.get('/api/chart/:symbol', async (req, res) => {
    try {
        const tick = await getLiveTick(req.params.symbol);
        const basePrice = tick.price;
        const data = [];
        let currentPrice = basePrice;
        let time = Math.floor(Date.now() / 1000);
        for (let i = 60; i > 0; i--) {
            const open = currentPrice;
            const change = (Math.random() - 0.5) * (basePrice * 0.003); 
            const close = open + change;
            const high = Math.max(open, close) + (Math.random() * (basePrice * 0.001));
            const low = Math.min(open, close) - (Math.random() * (basePrice * 0.001));
            data.push({ time: time - (i * 3600), open: Number(open.toFixed(2)), high: Number(high.toFixed(2)), low: Number(low.toFixed(2)), close: Number(close.toFixed(2)) });
            currentPrice = close;
        }
        res.json(data);
    } catch (e) { res.json([]); }
});

// 3. NEWS & CALENDAR (Fixed Undefined Error)
app.get('/api/news', async (req, res) => {
    const now = Date.now();

    if (now - lastCalendarFetch > CACHE_TIME) {
        try {
            const headers = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' };
            const ffRes = await axios.get('https://nfs.faireconomy.media/ff_calendar_thisweek.json', { headers, timeout: 4000 });
            if (ffRes.data && ffRes.data.length > 0) {
                cachedCalendar = ffRes.data.map(ev => ({
                    title: ev.title || "Economic Event", 
                    country: ev.country || "USD", 
                    currency: ev.currency || "USD",
                    rawDate: ev.date, 
                    impact: ev.impact || "Low", 
                    forecast: ev.forecast || "-", 
                    previous: ev.previous || "-"
                }));
                lastCalendarFetch = now;
            }
        } catch (e) {
            console.log("FF blocked. Using Biquote fallback.");
            if (cachedCalendar.length === 0) {
                try {
                    const bqEvents = await bq.calendar();
                    cachedCalendar = bqEvents.map(ev => {
                        // Sanitize bq data to prevent undefined
                        let cur = ev.currency || ev.countryCode || ev.country || "USD";
                        if (typeof cur !== 'string') cur = "USD";
                        
                        return {
                            title: ev.name || ev.title || "Economic Event", 
                            country: ev.countryCode || ev.country || "Global", 
                            currency: cur,
                            rawDate: ev.time || ev.date || new Date().toISOString(), 
                            impact: ev.importance || "High", 
                            forecast: (ev.forecast !== undefined && ev.forecast !== null) ? String(ev.forecast) : "-", 
                            previous: (ev.previous !== undefined && ev.previous !== null) ? String(ev.previous) : "-"
                        };
                    });
                } catch (err) {
                    // Ultimate Failsafe
                    const localISOTime = new Date().toISOString();
                    cachedCalendar = [
                        { title: "FOMC Member Speaks", country: "USD", currency: "USD", rawDate: localISOTime, impact: "High", forecast: "-", previous: "-" },
                        { title: "Crude Oil Inventories", country: "USD", currency: "USD", rawDate: localISOTime, impact: "Medium", forecast: "-1.2M", previous: "2.4M" }
                    ];
                }
            }
        }
    }

    if (now - lastNewsFetch > 120000) {
        try {
            const [yahoo, mw] = await Promise.allSettled([
                axios.get('https://finance.yahoo.com/news/rssindex', { timeout: 4000, headers: {'User-Agent': 'Mozilla/5.0'} }),
                axios.get('https://feeds.content.dowjones.io/public/rss/mw_topstories', { timeout: 4000, headers: {'User-Agent': 'Mozilla/5.0'} })
            ]);

            let allNews = [];
            const parseFeed = (data) => {
                if(!data) return [];
                const items = data.split('<item>').slice(1, 6);
                return items.map(item => ({
                    title: item.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/)?.[1]?.replace(/<[^>]+>/g, '').trim() || "Market Update",
                    link: item.match(/<link>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/link>/)?.[1]?.trim() || "#",
                    rawDate: item.match(/<pubDate>([\s\S]*?)<\/pubDate>/)?.[1] ? new Date(item.match(/<pubDate>([\s\S]*?)<\/pubDate>/)[1]).toISOString() : new Date().toISOString()
                }));
            };

            if (yahoo.status === 'fulfilled') allNews.push(...parseFeed(yahoo.value.data));
            if (mw.status === 'fulfilled') allNews.push(...parseFeed(mw.value.data));
            
            if (allNews.length > 0) {
                cachedNews = allNews;
                lastNewsFetch = now;
            }
        } catch (e) {
            if (cachedNews.length === 0) {
                cachedNews = [{ title: "Global markets await central bank decisions.", link: "#", rawDate: new Date().toISOString() }];
            }
        }
    }

    res.json({ news: cachedNews, calendar: cachedCalendar });
});

// 4. AI CHAT
app.post('/api/chat', async (req, res) => {
  try {
    const userMessage = req.body.message;
    const tvSymbol = req.body.symbol || 'OANDA:XAUUSD';

    let bqSymbol = 'XAUUSD'; let assetName = 'Gold (XAUUSD)';
    if (tvSymbol.includes('BTC')) { bqSymbol = 'BTCUSD'; assetName = 'Bitcoin (BTCUSD)'; }
    else if (tvSymbol.includes('ETH')) { bqSymbol = 'ETHUSD'; assetName = 'Ethereum (ETHUSD)'; }
    else if (tvSymbol.includes('XAG')) { bqSymbol = 'XAGUSD'; assetName = 'Silver (XAGUSD)'; }
    else if (tvSymbol.includes('OIL')) { bqSymbol = 'USOIL'; assetName = 'Crude Oil (USOIL)'; }
    else if (tvSymbol.includes('JPY')) { bqSymbol = 'USDJPY'; assetName = 'USD/JPY'; }
    else if (tvSymbol.includes('NAS')) { bqSymbol = 'US500'; assetName = 'NASDAQ (NAS100)'; }

    const tick = await getLiveTick(bqSymbol);

    const prompt = `
      You are Alex, an elite institutional trader and my brother. You use Smart Money Concepts (SMC).
      Live Data for ${assetName}: Price: ${tick.price.toFixed(2)}, 24h Change: ${tick.change.toFixed(2)}%
      My question: "${userMessage}"
      RULES:
      1. Give exact LONG and SHORT entries, SL, and TP based strictly on the LIVE price provided above.
      2. Explain the EXACT reason.
      3. Talk like a brother, confident and direct.
      4. DO NOT use markdown tables or dashes.
    `;

    const response = await axios.post(
      'https://api.groq.com/openai/v1/chat/completions',
      { model: 'openai/gpt-oss-20b', messages: [{ role: 'user', content: prompt }], temperature: 0.6 },
      { headers: { 'Authorization': `Bearer ${process.env.GROQ_API_KEY}`, 'Content-Type': 'application/json' } }
    );

    res.json({ reply: response.data.choices[0].message.content });
  } catch (error) { res.status(500).json({ reply: "❌ Error connecting to AI." }); }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`\n🚀 Server running on port ${PORT}`);
});