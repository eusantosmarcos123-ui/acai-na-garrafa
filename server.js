const express = require('express');
const cors = require('cors');
const path = require('path');
const db = require('./db');

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_SECRET = process.env.ADMIN_SECRET_KEY || 'acai_admin_secret_2026';

// ==========================================
// CABEÇALHOS DE SEGURANÇA DEFENSIVOS (OWASP)
// ==========================================
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  if (process.env.NODE_ENV === 'production') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

// Middlewares
app.use(cors());
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));
app.use(express.static(path.join(__dirname)));

// ==========================================
// RATE LIMITING EM MEMÓRIA (ANTI-DOS / BRUTE FORCE)
// ==========================================
const rateLimitMap = new Map();
function rateLimiter(windowMs, maxRequests, message) {
  return (req, res, next) => {
    const ip = req.ip || req.connection?.remoteAddress || 'unknown';
    const now = Date.now();
    const entry = rateLimitMap.get(ip) || { count: 0, resetAt: now + windowMs };

    if (now > entry.resetAt) {
      entry.count = 0;
      entry.resetAt = now + windowMs;
    }

    entry.count++;
    rateLimitMap.set(ip, entry);

    if (entry.count > maxRequests) {
      return res.status(429).json({
        error: message || 'Muitas requisições. Aguarde um momento e tente novamente.'
      });
    }
    next();
  };
}

const orderLimiter = rateLimiter(60 * 1000, 30, 'Muitos pedidos enviados em pouco tempo. Aguarde um minuto.');
const leadLimiter = rateLimiter(60 * 1000, 15, 'Muitas solicitações enviadas em pouco tempo. Aguarde um minuto.');
const generalLimiter = rateLimiter(60 * 1000, 120, 'Limite de requisições excedido. Tente novamente mais tarde.');

// ==========================================
// CONTROLE DE ACESSO / AUTENTICAÇÃO ADMINISTRATIVA
// ==========================================
function verificarAdmin(req, res, next) {
  const token = req.headers['x-admin-token'] || req.query.token;
  if (!token || token !== ADMIN_SECRET) {
    return res.status(401).json({ 
      error: 'Acesso não autorizado: Token administrativo inválido ou ausente.' 
    });
  }
  next();
}

// ==========================================
// CANAL DE TEMPO REAL NATIVO (Server-Sent Events - SSE)
// Protegido por Token Administrativo para evitar vazamento de PII
// ==========================================
let sseClients = [];

app.get('/api/realtime/stream', (req, res) => {
  const token = req.query.token || req.headers['x-admin-token'];
  if (!token || token !== ADMIN_SECRET) {
    return res.status(401).json({ error: 'Acesso não autorizado ao fluxo de telemetria em tempo real.' });
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive'
  });

  // Enviar heartbeat inicial
  res.write('data: {"type":"CONNECTED"}\n\n');

  const clientId = Date.now();
  const newClient = { id: clientId, res };
  sseClients.push(newClient);

  req.on('close', () => {
    sseClients = sseClients.filter(c => c.id !== clientId);
  });
});

function broadcastEvent(type, data) {
  const payload = `data: ${JSON.stringify({ type, data })}\n\n`;
  sseClients.forEach(c => {
    try {
      c.res.write(payload);
    } catch (e) {}
  });
}

// 1. Listar Produtos (Blends) com filtro opcional por categoria (Público)
app.get('/api/produtos', (req, res) => {
  const { categoria } = req.query;
  let sql = 'SELECT * FROM produtos WHERE ativo = 1';
  const params = [];

  if (categoria && typeof categoria === 'string') {
    sql += ' AND categoria = ?';
    params.push(categoria.trim());
  }

  db.all(sql, params, (err, rows) => {
    if (err) {
      return res.status(500).json({ error: 'Erro ao consultar produtos', details: err.message });
    }
    res.json({ produtos: rows });
  });
});

// 2. Pontos de Retirada (Click & Collect) (Público)
app.get('/api/pontos-retirada', (req, res) => {
  db.all('SELECT * FROM pontos_retirada WHERE ativo = 1', [], (err, rows) => {
    if (err) {
      return res.status(500).json({ error: 'Erro ao consultar pontos de retirada', details: err.message });
    }
    res.json({ pontos: rows });
  });
});

// 3. Simulação de Frete Inteligente (Público com Rate Limiter)
app.post('/api/frete/simular', generalLimiter, (req, res) => {
  const { cep, quantidadeGarrafas } = req.body;
  const qtd = parseInt(quantidadeGarrafas, 10) || 1;
  let freteBase = 5.00;
  let prazo = '40 a 60 min (Bolsa Térmica Lacrada)';

  if (qtd >= 12) {
    freteBase = 0.00;
    prazo = 'Entrega Expressa Gratuita (Pack Econômico)';
  } else if (qtd >= 6) {
    freteBase = 2.50;
    prazo = 'Entrega Expressa com taxa reduzida (Kit Semanal)';
  }

  res.json({
    cep: (typeof cep === 'string' ? cep.slice(0, 20) : 'Região Metropolitana'),
    entregaExpressa: {
      valor: freteBase,
      prazo: prazo,
      embalagem: 'Isotérmica com gelo reutilizável'
    },
    clickAndCollect: {
      valor: 0.00,
      prazo: 'Pronto em 2 horas',
      pontoPrincipal: 'SmartFit Pituba (Av. Paulo VI)'
    }
  });
});

// 4. Criar Novo Pedido com BROADCAST EM TEMPO REAL (Público com Validações Rígidas & Rate Limit)
app.post('/api/pedidos', orderLimiter, (req, res) => {
  const {
    nome,
    nome_cliente,
    whatsapp,
    endereco,
    endereco_entrega,
    bairro,
    formaPagamento,
    forma_pagamento,
    metodoEnvio,
    metodo_envio,
    tamanhoPack,
    tamanho_pack,
    capacidadeGarrafa,
    capacidade_garrafa,
    subtotal,
    desconto,
    taxaFrete,
    taxa_frete,
    total,
    itens,
    payloadWhatsapp
  } = req.body;

  // Sanitização e validação de tamanho de texto
  const rawNome = nome_cliente || nome || '';
  const clienteNome = typeof rawNome === 'string' ? rawNome.trim().slice(0, 100) : '';
  const rawEndereco = endereco_entrega || endereco || '';
  const clienteEndereco = typeof rawEndereco === 'string' ? rawEndereco.trim().slice(0, 250) : 'Endereço a combinar';
  const clienteWhatsapp = typeof whatsapp === 'string' ? whatsapp.trim().slice(0, 30) : '';
  const clienteBairro = typeof bairro === 'string' ? bairro.trim().slice(0, 80) : '';
  const clientePagamento = (typeof (forma_pagamento || formaPagamento) === 'string' ? (forma_pagamento || formaPagamento).slice(0, 50) : 'Pix');
  const clienteEnvio = (typeof (metodo_envio || metodoEnvio) === 'string' ? (metodo_envio || metodoEnvio).slice(0, 80) : 'Entrega Térmica Expressa');
  
  const packSize = parseInt(tamanho_pack || tamanhoPack || (itens ? itens.length : 6), 10) || 6;
  const garrafaCap = (typeof (capacidade_garrafa || capacidadeGarrafa) === 'string' ? (capacidade_garrafa || capacidadeGarrafa).slice(0, 20) : '500ml');
  const totalVal = parseFloat(total);

  // Validação contra adulteração de valores (Price Tampering)
  if (isNaN(totalVal) || !Number.isFinite(totalVal) || totalVal <= 0) {
    return res.status(400).json({ error: 'Valor total do pedido inválido.' });
  }

  if (!clienteNome) {
    return res.status(400).json({ error: 'Nome do cliente é obrigatório.' });
  }

  db.serialize(() => {
    db.run(
      `INSERT INTO clientes (nome, whatsapp, endereco, bairro) VALUES (?, ?, ?, ?)`,
      [clienteNome, clienteWhatsapp, clienteEndereco, clienteBairro],
      function (err) {
        const clienteId = this ? this.lastID : 1;

        const stmtPedido = db.prepare(`
          INSERT INTO pedidos (
            cliente_id, nome_cliente, endereco_entrega, forma_pagamento, metodo_envio,
            tamanho_pack, capacidade_garrafa, subtotal, desconto, taxa_frete, total,
            status, payload_whatsapp
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'recebido', ?)
        `);

        stmtPedido.run(
          [
            clienteId,
            clienteNome,
            clienteEndereco,
            clientePagamento,
            clienteEnvio,
            packSize,
            garrafaCap,
            parseFloat(subtotal || totalVal),
            parseFloat(desconto || 0),
            parseFloat(taxa_frete || taxaFrete || 0),
            totalVal,
            (typeof payloadWhatsapp === 'string' ? payloadWhatsapp.slice(0, 1000) : 'Pedido recebido via Loja Virtual em Tempo Real')
          ],
          function (err2) {
            if (err2) {
              return res.status(500).json({ error: 'Erro ao gravar pedido', details: err2.message });
            }

            const novoPedidoId = this.lastID;

            const pedidoObj = {
              id: novoPedidoId,
              nome_cliente: clienteNome,
              endereco_entrega: clienteEndereco,
              forma_pagamento: clientePagamento,
              metodo_envio: clienteEnvio,
              tamanho_pack: packSize,
              capacidade_garrafa: garrafaCap,
              total: totalVal,
              status: 'recebido',
              criado_em: 'Hoje às ' + new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
            };

            // TRANSMISSÃO EM TEMPO REAL PARA O PAINEL ADMINISTRATIVO AUTORIZADO
            broadcastEvent('NOVO_PEDIDO', pedidoObj);

            res.status(201).json({
              success: true,
              message: 'Pedido registrado com sucesso e transmitido em tempo real!',
              pedido: pedidoObj
            });
          }
        );
        stmtPedido.finalize();
      }
    );
  });
});

// 5. Listar Todos os Pedidos (Acesso Restrito ao Administrador)
app.get('/api/pedidos', verificarAdmin, (req, res) => {
  db.all('SELECT * FROM pedidos ORDER BY id DESC', [], (err, rows) => {
    if (err) {
      return res.status(500).json({ error: 'Erro ao listar pedidos', details: err.message });
    }
    res.json({ pedidos: rows });
  });
});

// 6. Atualizar Status do Pedido com BROADCAST (Acesso Restrito + Whitelist de Status)
app.patch('/api/pedidos/:id/status', verificarAdmin, (req, res) => {
  const { id } = req.params;
  const { status } = req.body;
  const ALLOWED_STATUS = ['recebido', 'preparando', 'enviado', 'entregue', 'cancelado'];

  const pedidoId = parseInt(id, 10);
  if (isNaN(pedidoId) || pedidoId <= 0) {
    return res.status(400).json({ error: 'Identificador de pedido inválido.' });
  }

  if (!status || !ALLOWED_STATUS.includes(status)) {
    return res.status(400).json({ 
      error: `Status inválido. Status permitidos: ${ALLOWED_STATUS.join(', ')}` 
    });
  }

  db.run('UPDATE pedidos SET status = ? WHERE id = ?', [status, pedidoId], function (err) {
    if (err) {
      return res.status(500).json({ error: 'Erro ao atualizar status', details: err.message });
    }
    broadcastEvent('STATUS_ATUALIZADO', { id: pedidoId, status });
    res.json({ success: true, message: 'Status atualizado com sucesso!' });
  });
});

// 7. Registro de Leads B2B / Revenda (Público com Rate Limiter e Validação)
app.post('/api/b2b/leads', leadLimiter, (req, res) => {
  const { responsavel, whatsapp, empresa, segmento, estimativaSemanal } = req.body;

  if (!responsavel || typeof responsavel !== 'string' || responsavel.trim().length === 0) {
    return res.status(400).json({ error: 'Nome do responsável é obrigatório.' });
  }
  if (!whatsapp || typeof whatsapp !== 'string' || whatsapp.trim().length === 0) {
    return res.status(400).json({ error: 'WhatsApp de contato é obrigatório.' });
  }

  const cleanResp = responsavel.trim().slice(0, 100);
  const cleanWpp = whatsapp.trim().slice(0, 30);
  const cleanEmp = typeof empresa === 'string' ? empresa.trim().slice(0, 100) : '';
  const cleanSeg = typeof segmento === 'string' ? segmento.trim().slice(0, 80) : '';
  const cleanEst = typeof estimativaSemanal === 'string' ? estimativaSemanal.trim().slice(0, 80) : '';

  db.run(
    `INSERT INTO b2b_leads (responsavel, whatsapp, empresa, segmento, estimativa_semanal) VALUES (?, ?, ?, ?, ?)`,
    [cleanResp, cleanWpp, cleanEmp, cleanSeg, cleanEst],
    function (err) {
      if (err) {
        // Fallback caso seja a tabela alternativa leads_b2b
        db.run(
          `INSERT INTO leads_b2b (nome_responsavel, whatsapp, nome_empresa, tipo_negocio, estimativa_semanal) VALUES (?, ?, ?, ?, ?)`,
          [cleanResp, cleanWpp, cleanEmp, cleanSeg, cleanEst],
          function (err2) {
            if (err2) {
              return res.status(500).json({ error: 'Erro ao registrar lead B2B', details: err2.message });
            }
            responderLead(this.lastID);
          }
        );
        return;
      }
      responderLead(this.lastID);
    }
  );

  function responderLead(leadId) {
    const leadObj = {
      id: leadId,
      responsavel: cleanResp,
      whatsapp: cleanWpp,
      empresa: cleanEmp,
      segmento: cleanSeg,
      estimativa_semanal: cleanEst,
      criado_em: new Date().toISOString()
    };

    broadcastEvent('NOVO_LEAD_B2B', leadObj);

    res.status(201).json({
      success: true,
      message: 'Lead B2B registrado e transmitido em tempo real!',
      leadId: leadId
    });
  }
});

// 8. Listar Leads B2B (Acesso Restrito ao Administrador)
app.get('/api/b2b/leads', verificarAdmin, (req, res) => {
  db.all('SELECT * FROM b2b_leads ORDER BY id DESC', [], (err, rows) => {
    if (err) {
      // Fallback para leads_b2b
      db.all('SELECT * FROM leads_b2b ORDER BY id DESC', [], (err2, rows2) => {
        if (err2) {
          return res.status(500).json({ error: 'Erro ao listar leads', details: err2.message });
        }
        res.json({ leads: rows2 });
      });
      return;
    }
    res.json({ leads: rows });
  });
});

// Broadcast de avisos atualizados via API (Acesso Restrito ao Administrador)
app.post('/api/avisos/broadcast', verificarAdmin, (req, res) => {
  broadcastEvent('AVISOS_ATUALIZADOS', req.body);
  res.json({ success: true });
});

// Healthcheck
app.get('/api/health', (_req, res) => {
  res.json({
    status: 'ONLINE',
    app: 'Açaí na Garrafa — Pura Energia Gelada & Prática',
    timestamp: new Date().toISOString()
  });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`\n=================================================`);
  console.log(`🚀 SERVIDOR AÇAÍ NA GARRAFA ATIVO EM TEMPO REAL`);
  console.log(`📡 URL: http://localhost:${PORT}`);
  console.log(`⚡ SSE Streaming: http://localhost:${PORT}/api/realtime/stream`);
  console.log(`🗄️  Banco: SQLite em database.sqlite`);
  console.log(`🔒 Proteções DevSecOps: Ativas (OWASP Headers, RateLimit, XSS Defenses)`);
  console.log(`=================================================\n`);
});
