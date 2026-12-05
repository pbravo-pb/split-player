/* Leitor de faixas — partilhado entre a app do Mac e o leitor do telemóvel.

   Leitor.abrir(elemento, musica, carregar, opcoes)
     musica   = { id, titulo, faixas: [{ id, nome, contem? }] }
     carregar = async faixa => ArrayBuffer com o áudio dessa faixa
     opcoes   = { linkFaixa?: faixa => url para descarregar (opcional) }
   Leitor.fechar()

   Velocidade sem mudar o tom: WSOLA num Web Worker. Os alinhamentos são calculados
   sobre a mistura de todas as faixas e aplicados a todas, para ficarem em fase. */
window.Leitor = (() => {
  const $ = s => document.querySelector(s);
  const fmt = s => { s = Math.max(0, s); return Math.floor(s/60) + ":" + String(Math.floor(s%60)).padStart(2,"0"); };
  const fmtD = s => { s = Math.max(0, s); return Math.floor(s/60) + ":" + (s%60).toFixed(1).padStart(4,"0"); };
  const esc = s => String(s).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));

  /* ================= WSOLA ================= */
  const WORKER_SRC = `
  onmessage = e => {
    const { id, t, canais } = e.data;
    const N = 2048, Hs = N / 2, DELTA = 384, PASSO = 8;
    const L = canais[0].length;
    const mix = new Float32Array(L);
    for (const c of canais) for (let i = 0; i < L; i++) mix[i] += c[i];
    const nFrames = Math.ceil(L / (Hs * t)) + 1;
    const pos = new Int32Array(nFrames);
    const corr = (a, b) => {
      let s = 0;
      if (a + N <= L && b + N <= L) { for (let n = 0; n < N; n += PASSO) s += mix[a + n] * mix[b + n]; }
      else { for (let n = 0; n < N; n += PASSO) { const i = a + n, j = b + n; if (i < L && j < L) s += mix[i] * mix[j]; } }
      return s;
    };
    let prev = 0;
    for (let k = 1; k < nFrames; k++) {
      const nominal = Math.round(k * Hs * t), alvo = prev + Hs;
      const dMin = Math.max(-DELTA, -nominal);
      let melhor = -Infinity, melhorD = 0;
      for (let d = dMin; d <= DELTA; d += 4) { const s = corr(alvo, nominal + d); if (s > melhor) { melhor = s; melhorD = d; } }
      const base = melhorD;
      for (let d = Math.max(dMin, base - 3); d <= Math.min(DELTA, base + 3); d++) { const s = corr(alvo, nominal + d); if (s > melhor) { melhor = s; melhorD = d; } }
      pos[k] = nominal + melhorD; prev = pos[k];
      if (k % 400 === 0) postMessage({ id, progresso: 0.85 * k / nFrames });
    }
    const outLen = (nFrames - 1) * Hs + N;
    const w = new Float32Array(N);
    for (let n = 0; n < N; n++) w[n] = 0.5 - 0.5 * Math.cos(2 * Math.PI * n / N);
    const saidas = canais.map(c => {
      const o = new Float32Array(outLen);
      for (let k = 0; k < nFrames; k++) {
        const p = pos[k], b = k * Hs, lim = Math.min(N, L - p);
        for (let n = 0; n < lim; n++) o[b + n] += w[n] * c[p + n];
      }
      return o;
    });
    postMessage({ id, saidas }, saidas.map(s => s.buffer));
  };`;
  let worker = null, pedidoId = 0;
  function esticar(buffers, t, aoProgredir) {
    if (worker && aPreparar) { worker.terminate(); worker = null; }   // abandonar um cálculo que já não interessa
    worker = worker || new Worker(URL.createObjectURL(new Blob([WORKER_SRC], { type: "text/javascript" })));
    const id = ++pedidoId;
    const canais = [], forma = [];
    buffers.forEach(b => { forma.push(b.numberOfChannels); for (let c = 0; c < b.numberOfChannels; c++) canais.push(b.getChannelData(c).slice()); });
    return new Promise(resolve => {
      worker.onmessage = e => {
        if (e.data.id !== pedidoId) return;
        if (e.data.progresso != null) return aoProgredir(e.data.progresso);
        let i = 0;
        resolve(buffers.map((b, k) => {
          const nb = ctx.createBuffer(forma[k], e.data.saidas[0].length, b.sampleRate);
          for (let c = 0; c < forma[k]; c++) nb.copyToChannel(e.data.saidas[i++], c);
          return nb;
        }));
      };
      worker.postMessage({ id, t, canais }, canais.map(c => c.buffer));
    }).then(r => id === pedidoId ? r : null);
  }

  /* ================= estado =================
     Posições (posicao, ciclo.a/b) em segundos da música original. As faixas são
     esticadas por t = vel / fatorTom e tocadas a playbackRate = fatorTom. */
  let ctx = null, master = null, pistas = [], duracao = 0, aTocar = false, inicioCtx = 0, posicao = 0, raf = null;
  let ciclo = { a: null, b: null, ativo: false };
  let vel = 1, semis = 0, cache = null, aPreparar = null, retomar = false, abertoId = null, volGeral = 1;
  const fatorTom = () => Math.pow(2, semis / 12);
  const fatorTempo = () => vel / fatorTom();

  function garantirCtx() {
    if (!ctx) {
      ctx = new (window.AudioContext || window.webkitAudioContext)();
      master = ctx.createGain(); master.connect(ctx.destination);
    }
  }

  function fechar() {
    parar(); abertoId = null; pistas = []; cache = null; aPreparar = null; retomar = false;
    if (worker) { worker.terminate(); worker = null; }
  }

  async function abrir(el, musica, carregar, opcoes = {}) {
    fechar();
    const meu = abertoId = musica.id + ":" + Date.now();
    posicao = 0; ciclo = { a: null, b: null, ativo: false };
    el.innerHTML = `<div class="carregar">A preparar <b>${esc(musica.titulo)}</b>…</div>`;
    garantirCtx();
    const buffers = await Promise.all(musica.faixas.map(async f => ctx.decodeAudioData(await carregar(f))));
    if (abertoId !== meu) return false;
    duracao = Math.max(...buffers.map(b => b.duration));
    pistas = musica.faixas.map((f, i) => {
      const gain = ctx.createGain(); gain.connect(master);
      return { ...f, buffer: buffers[i], gain, vol: 1, mute: false, solo: false, fonte: null };
    });
    desenhar(el, musica, opcoes);
    if (Math.abs(fatorTempo() - 1) > 1e-3) prepararBuffers();
    return true;
  }

  function prepararBuffers() {
    const t = fatorTempo();
    if (Math.abs(t - 1) < 1e-3) { estado(""); return Promise.resolve(pistas.map(p => p.buffer)); }
    if (cache && cache.t === t) return Promise.resolve(cache.buffers);
    if (aPreparar && aPreparar.t === t) return aPreparar.promessa;
    const meu = abertoId;
    estado("A ajustar a velocidade… 0%");
    const promessa = esticar(pistas.map(p => p.buffer), t, f => estado(`A ajustar a velocidade… ${Math.round(f*100)}%`))
      .then(bufs => {
        if (!bufs || abertoId !== meu) return null;
        cache = { t, buffers: bufs }; aPreparar = null; estado("");
        return bufs;
      });
    aPreparar = { t, promessa };
    return promessa;
  }
  function estado(txt) { const el = $("#estado"); if (el) el.textContent = txt; }

  /* ================= interface ================= */
  function desenhar(el, m, opcoes) {
    el.innerHTML = `
      <div class="cabeca">
        <button class="play" id="play" aria-label="Tocar"></button>
        <div class="titulo"><h3>${esc(m.titulo)}</h3>
          <div class="tempo" id="tempo">0:00 / ${fmt(duracao)}</div>
          <div class="estado" id="estado"></div></div>
      </div>
      <div class="comandos">
        <div class="grupo" title="Velocidade (o tom mantém-se)">
          <span class="rot">Velocidade</span>
          <button class="peq quad" id="velMenos" aria-label="Mais devagar">−</button>
          <span class="valor" id="velVal">100%</span>
          <button class="peq quad" id="velMais" aria-label="Mais depressa">+</button>
          <input type="range" id="velRange" min="50" max="125" step="5" value="100" aria-label="Velocidade">
        </div>
        <div class="grupo" title="Transpor o tom em meios-tons">
          <span class="rot">Tom</span>
          <button class="peq quad" id="tomMenos" aria-label="Baixar meio-tom">−</button>
          <span class="valor" id="tomVal">0</span>
          <button class="peq quad" id="tomMais" aria-label="Subir meio-tom">+</button>
        </div>
        <div class="grupo">
          <span class="rot">Secção</span>
          <button class="peq" id="marcaA" title="Marca o início na posição atual">Início A</button>
          <button class="peq" id="marcaB" title="Marca o fim na posição atual">Fim B</button>
          <button class="peq" id="repetir" title="Repetir a secção (tecla L)">⟲ Repetir</button>
          <button class="peq" id="limpar" title="Apagar a secção">Limpar</button>
        </div>
        <div class="grupo">
          <span class="rot">Geral</span>
          <input type="range" id="masterVol" min="0" max="1.5" step="0.01" value="${volGeral}" aria-label="Volume geral">
        </div>
        <button class="peq" id="repor" title="Velocidade 100%, tom original">Repor</button>
      </div>
      <div id="faixas">${pistas.map((p, i) => `
        <div class="faixa" data-i="${i}">
          <div class="ctl">
            <b>${esc(p.nome)}</b><small>${p.contem ? esc(p.contem.join(", ")) : "&nbsp;"}</small>
            <div class="linha">
              <button class="ms m" data-acao="mute" title="Silenciar" aria-label="Silenciar ${esc(p.nome)}">M</button>
              <button class="ms s" data-acao="solo" title="Só esta" aria-label="Só ${esc(p.nome)}">S</button>
              <input type="range" min="0" max="1.5" step="0.01" value="1" data-acao="vol" aria-label="Volume ${esc(p.nome)}">
              ${opcoes.linkFaixa ? `<a class="baixar" href="${esc(opcoes.linkFaixa(p))}" download="${esc(m.titulo)} - ${esc(p.nome)}.flac" title="Descarregar">⤓</a>` : ""}
            </div>
          </div>
          <div class="onda"><canvas></canvas><div class="seccao" hidden></div><div class="cursor"></div></div>
        </div>`).join("")}
      </div>
      <p class="dica">
        <b>Toca/clica</b> na onda para saltar · <b>arrasta</b> na onda para escolher uma secção e repeti-la · S = só esta faixa, M = silenciar.
        <span class="teclas"><br><kbd>Espaço</kbd> tocar/pausar · <kbd>L</kbd> repetir secção · <kbd>←</kbd> <kbd>→</kbd> 5 s · <kbd>−</kbd> <kbd>+</kbd> velocidade</span>
      </p>`;
    document.querySelectorAll(".faixa").forEach((f, i) => desenharOnda(f.querySelector("canvas"), pistas[i].buffer));

    $("#play").onclick = alternar;
    $("#velMenos").onclick = () => mudarVel(vel - 0.05);
    $("#velMais").onclick = () => mudarVel(vel + 0.05);
    $("#velRange").oninput = e => { $("#velVal").textContent = e.target.value + "%"; };
    $("#velRange").onchange = e => mudarVel(e.target.value / 100);
    $("#tomMenos").onclick = () => mudarTom(semis - 1);
    $("#tomMais").onclick = () => mudarTom(semis + 1);
    $("#repor").onclick = () => aplicarVelTom(1, 0);
    master.gain.value = volGeral;
    $("#masterVol").oninput = e => { volGeral = +e.target.value; master.gain.setTargetAtTime(volGeral, ctx.currentTime, 0.015); };
    $("#marcaA").onclick = () => { ciclo.a = tempoAtual(); if (ciclo.b != null && ciclo.b <= ciclo.a + 0.2) { ciclo.b = null; ciclo.ativo = false; } atualizarCiclo(true); };
    $("#marcaB").onclick = () => { const t = tempoAtual(); if (ciclo.a != null && t > ciclo.a + 0.2) { ciclo.b = t; ciclo.ativo = true; atualizarCiclo(true); } };
    $("#repetir").onclick = alternarCiclo;
    $("#limpar").onclick = () => { ciclo = { a: null, b: null, ativo: false }; atualizarCiclo(true); };

    const faixas = $("#faixas");
    faixas.addEventListener("click", e => {
      const f = e.target.closest(".faixa"); if (!f) return;
      const p = pistas[f.dataset.i], acao = e.target.dataset.acao;
      if (acao === "mute") p.mute = !p.mute;
      else if (acao === "solo") p.solo = !p.solo;
      else return;
      aplicarGanhos();
    });
    faixas.addEventListener("input", e => {
      if (e.target.dataset.acao !== "vol") return;
      pistas[e.target.closest(".faixa").dataset.i].vol = +e.target.value; aplicarGanhos();
    });

    /* tocar/clicar = saltar; arrastar = escolher secção */
    let arrasto = null;
    faixas.addEventListener("pointerdown", e => {
      const onda = e.target.closest(".onda"); if (!onda) return;
      const r = onda.getBoundingClientRect();
      arrasto = { r, x0: e.clientX, t0: (e.clientX - r.left) / r.width * duracao, moveu: false };
      onda.setPointerCapture(e.pointerId);
    });
    faixas.addEventListener("pointermove", e => {
      if (!arrasto) return;
      if (Math.abs(e.clientX - arrasto.x0) > 6) arrasto.moveu = true;
      if (!arrasto.moveu) return;
      const t = Math.max(0, Math.min(duracao, (e.clientX - arrasto.r.left) / arrasto.r.width * duracao));
      mostrarSeccao(Math.min(arrasto.t0, t), Math.max(arrasto.t0, t), false);
    });
    faixas.addEventListener("pointercancel", () => { arrasto = null; atualizarCiclo(false); });
    faixas.addEventListener("pointerup", e => {
      if (!arrasto) return;
      const a = arrasto; arrasto = null;
      const t = Math.max(0, Math.min(duracao, (e.clientX - a.r.left) / a.r.width * duracao));
      if (!a.moveu) return saltar(t);
      const ini = Math.min(a.t0, t), fim = Math.max(a.t0, t);
      if (fim - ini < 0.3) return atualizarCiclo(false);
      ciclo = { a: ini, b: fim, ativo: true };
      const estava = aTocar; parar(); posicao = ini; atualizarCiclo(false);
      if (estava) tocar(); else desenharCursor();
    });

    iconePlay(); aplicarGanhos(); atualizarCiclo(false); atualizarVelTomUI(); desenharCursor();
  }

  function desenharOnda(canvas, buf) {
    const dpr = devicePixelRatio || 1, w = Math.max(1, Math.round(canvas.clientWidth * dpr)), h = Math.round(canvas.clientHeight * dpr);
    canvas.width = w; canvas.height = h;
    const c = canvas.getContext("2d"), dados = buf.getChannelData(0), passo = Math.max(1, Math.floor(dados.length / w));
    let picoMax = 0.01; const picos = [];
    for (let x = 0; x < w; x++) {
      let p = 0; const ini = x * passo;
      for (let j = 0; j < passo; j += 8) { const v = Math.abs(dados[ini + j] || 0); if (v > p) p = v; }
      picos.push(p); if (p > picoMax) picoMax = p;
    }
    c.fillStyle = getComputedStyle(document.documentElement).getPropertyValue("--acento");
    picos.forEach((p, x) => { const a = Math.max(1, p / picoMax * h * 0.92); c.fillRect(x, (h - a) / 2, 1, a); });
  }

  function aplicarGanhos() {
    const algumSolo = pistas.some(p => p.solo);
    document.querySelectorAll(".faixa").forEach((el, i) => {
      const p = pistas[i], ouve = !p.mute && (!algumSolo || p.solo);
      p.gain.gain.setTargetAtTime(ouve ? p.vol : 0, ctx.currentTime, 0.015);
      el.classList.toggle("calada", !ouve);
      el.querySelector(".m").classList.toggle("on", p.mute);
      el.querySelector(".s").classList.toggle("on", p.solo);
    });
  }

  /* ---------- velocidade e tom ---------- */
  function mudarVel(v) { aplicarVelTom(Math.round(Math.max(0.5, Math.min(1.25, v)) * 100) / 100, semis); }
  function mudarTom(s) { aplicarVelTom(vel, Math.max(-6, Math.min(6, s))); }
  async function aplicarVelTom(v, s) {
    if (v === vel && s === semis) return atualizarVelTomUI();
    if (aTocar) retomar = true;
    parar();
    vel = v; semis = s; atualizarVelTomUI();
    const bufs = await prepararBuffers();
    if (bufs && retomar && v === vel && s === semis && !aTocar) { retomar = false; tocar(); }
  }
  function atualizarVelTomUI() {
    if (!$("#velVal")) return;
    $("#velVal").textContent = Math.round(vel * 100) + "%";
    $("#velRange").value = Math.round(vel * 100);
    $("#tomVal").textContent = semis > 0 ? "+" + semis : String(semis);
    $("#velMenos").disabled = vel <= 0.5; $("#velMais").disabled = vel >= 1.25;
    $("#tomMenos").disabled = semis <= -6; $("#tomMais").disabled = semis >= 6;
    $("#repor").disabled = vel === 1 && semis === 0;
  }

  /* ---------- reprodução ---------- */
  function tempoAtual() {
    if (!aTocar) return posicao;
    let t = posicao + Math.max(0, ctx.currentTime - inicioCtx) * vel;
    if (ciclo.ativo && ciclo.b != null && t >= ciclo.a) t = ciclo.a + ((t - ciclo.a) % (ciclo.b - ciclo.a));
    return Math.min(t, duracao);
  }

  async function tocar() {
    if (aTocar || !pistas.length) return;
    if (ctx.state !== "running") await ctx.resume();
    const bufs = await prepararBuffers();
    if (!bufs || aTocar) return;
    if (posicao >= duracao - 0.05) posicao = 0;
    if (ciclo.ativo && (posicao < ciclo.a || posicao >= ciclo.b)) posicao = ciclo.a;
    const t = fatorTempo(), r = fatorTom(), quando = ctx.currentTime + 0.05;
    pistas.forEach((p, i) => {
      const s = ctx.createBufferSource(); s.buffer = bufs[i]; s.playbackRate.value = r; s.connect(p.gain);
      if (ciclo.ativo) { s.loop = true; s.loopStart = ciclo.a / t; s.loopEnd = ciclo.b / t; }
      s.start(quando, posicao / t); p.fonte = s;
    });
    inicioCtx = quando; aTocar = true; iconePlay(); animar();
  }

  function parar() {
    if (aTocar) posicao = tempoAtual();
    pistas.forEach(p => { if (p.fonte) { try { p.fonte.stop(); } catch {} p.fonte.disconnect(); p.fonte = null; } });
    aTocar = false; cancelAnimationFrame(raf);
    if ($("#play")) iconePlay();
  }

  function alternar() { if (retomar) { retomar = false; return; } aTocar ? parar() : tocar(); }
  function saltar(t) { const estava = aTocar; parar(); posicao = Math.max(0, Math.min(t, duracao)); if (estava) tocar(); else desenharCursor(); }
  function alternarCiclo() { if (ciclo.a != null && ciclo.b != null) { ciclo.ativo = !ciclo.ativo; atualizarCiclo(true); } }

  function mostrarSeccao(a, b, ativa) {
    document.querySelectorAll(".seccao").forEach(s => {
      s.hidden = a == null || b == null;
      if (!s.hidden) { s.style.left = a / duracao * 100 + "%"; s.style.width = (b - a) / duracao * 100 + "%"; s.classList.toggle("ativa", ativa); }
    });
  }
  function atualizarCiclo(reiniciar) {
    $("#repetir").classList.toggle("on", ciclo.ativo);
    $("#repetir").disabled = ciclo.a == null || ciclo.b == null;
    $("#limpar").disabled = ciclo.a == null;
    $("#marcaA").textContent = ciclo.a != null ? "A " + fmtD(ciclo.a) : "Início A";
    $("#marcaB").textContent = ciclo.b != null ? "B " + fmtD(ciclo.b) : "Fim B";
    mostrarSeccao(ciclo.a, ciclo.b, ciclo.ativo);
    if (ciclo.a != null && ciclo.b == null) mostrarSeccao(ciclo.a, Math.min(duracao, ciclo.a + duracao * 0.002), false);
    if (reiniciar && aTocar) { const t = tempoAtual(); parar(); posicao = t; tocar(); }
  }

  function desenharCursor() {
    const t = tempoAtual();
    document.querySelectorAll(".onda .cursor").forEach(c => c.style.left = (t / duracao * 100) + "%");
    const el = $("#tempo"); if (el) el.textContent = fmt(t) + " / " + fmt(duracao);
  }
  function animar() {
    desenharCursor();
    if (aTocar && !ciclo.ativo && tempoAtual() >= duracao) { parar(); posicao = 0; desenharCursor(); return; }
    if (aTocar) raf = requestAnimationFrame(animar);
  }
  function iconePlay() {
    $("#play").innerHTML = aTocar
      ? '<svg viewBox="0 0 24 24"><rect x="6" y="5" width="4" height="14" fill="currentColor"/><rect x="14" y="5" width="4" height="14" fill="currentColor"/></svg>'
      : '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z" fill="currentColor"/></svg>';
    $("#play").setAttribute("aria-label", aTocar ? "Pausar" : "Tocar");
  }

  document.addEventListener("keydown", e => {
    if (!pistas.length || !$("#play") || e.metaKey || e.ctrlKey || e.altKey) return;
    const tag = document.activeElement.tagName;
    if (tag === "INPUT" && document.activeElement.type !== "range") return;
    if (e.code === "Space") { e.preventDefault(); document.activeElement.blur(); alternar(); }
    else if (e.key === "l" || e.key === "L") alternarCiclo();
    else if (e.key === "ArrowLeft" && tag !== "INPUT") { e.preventDefault(); saltar(tempoAtual() - 5); }
    else if (e.key === "ArrowRight" && tag !== "INPUT") { e.preventDefault(); saltar(tempoAtual() + 5); }
    else if (e.key === "-") mudarVel(vel - 0.05);
    else if (e.key === "+" || e.key === "=") mudarVel(vel + 0.05);
  });
  addEventListener("resize", () => document.querySelectorAll(".faixa").forEach((el, i) => pistas[i] && desenharOnda(el.querySelector("canvas"), pistas[i].buffer)));

  return {
    abrir, fechar, pausar: parar,
    get aTocar() { return aTocar; },
    _estado: () => ({ cache, pistas, ciclo, vel, semis, aTocar, fatorTom: fatorTom(), tempo: tempoAtual() }),
  };
})();
