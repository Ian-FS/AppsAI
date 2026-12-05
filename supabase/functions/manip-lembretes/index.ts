// Lembretes do app Manipulados.
// - Chamado a cada minuto pelo pg_cron (header x-cron-secret): envia push dos turnos pendentes.
// - Chamado pelo app com o token do usuário: envia uma notificação de teste para os aparelhos dele.
import { createClient } from "npm:@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { ...CORS, "Content-Type": "application/json" } });

function agoraSP() {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hour12: false,
    }).formatToParts(new Date()).map((x) => [x.type, x.value]),
  );
  return { dia: `${p.year}-${p.month}-${p.day}`, min: (Number(p.hour) % 24) * 60 + Number(p.minute) };
}
const toMin = (h: string) => { const [a, b] = h.split(":").map(Number); return a * 60 + b; };

type Payload = { title: string; body: string; tag: string; url: string };

async function envia(uid: string, payload: Payload) {
  const { data: subs } = await db.from("manip_push_inscricoes").select("endpoint,p256dh,auth").eq("user_id", uid);
  let ok = 0;
  for (const s of subs ?? []) {
    try {
      await webpush.sendNotification(
        { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
        JSON.stringify(payload),
        { TTL: 3600, urgency: "high" },
      );
      ok++;
    } catch (e) {
      const code = (e as { statusCode?: number }).statusCode;
      if (code === 404 || code === 410) await db.from("manip_push_inscricoes").delete().eq("endpoint", s.endpoint);
      else console.error("push falhou", code, String(e));
    }
  }
  return ok;
}

async function lembretes() {
  const { dia, min } = agoraSP();
  const { data: cfgs } = await db.from("manip_config").select("user_id,inicio").not("user_id", "is", null);
  const out: string[] = [];
  for (const c of cfgs ?? []) {
    if (c.inicio && dia < c.inicio) continue;
    const uid = c.user_id as string;
    const [{ data: turnos }, { data: prods }, { data: marks }, { data: enviados }, { count }] = await Promise.all([
      db.from("manip_turnos").select("id,nome,hora,itens").eq("user_id", uid).order("ordem"),
      db.from("manip_produtos").select("id,nome").eq("user_id", uid),
      db.from("manip_marcacoes").select("turno,produto").eq("user_id", uid).eq("dia", dia),
      db.from("manip_push_enviados").select("turno,tentativa").eq("user_id", uid).eq("dia", dia),
      db.from("manip_push_inscricoes").select("endpoint", { count: "exact", head: true }).eq("user_id", uid),
    ]);
    if (!count) continue;
    const nome = Object.fromEntries((prods ?? []).map((p) => [p.id, p.nome]));
    const feito = new Set((marks ?? []).map((m) => `${m.turno}.${m.produto}`));
    const ja = new Set((enviados ?? []).map((e) => `${e.turno}.${e.tentativa}`));
    for (const t of turnos ?? []) {
      const h = toMin(String(t.hora));
      const tentativa = min >= h && min < h + 30 ? 1 : min >= h + 30 && min < h + 120 ? 2 : 0;
      if (!tentativa || ja.has(`${t.id}.${tentativa}`)) continue;
      const pend = (t.itens as string[]).filter((p) => !feito.has(`${t.id}.${p}`));
      if (!pend.length) continue;
      // registra antes de enviar: se duas execuções se cruzarem, só uma consegue inserir
      const { error } = await db.from("manip_push_enviados").insert({ user_id: uid, dia, turno: t.id, tentativa });
      if (error) continue;
      const hora = String(t.hora).slice(0, 5);
      const n = await envia(uid, {
        title: tentativa === 1 ? `${hora} · ${t.nome}` : `Ainda pendente · ${t.nome}`,
        body: pend.map((p) => nome[p] ?? p).join(", "),
        tag: `${dia}-${t.id}`,
        url: "./#hoje",
      });
      out.push(`${t.id}#${tentativa}:${n}`);
    }
  }
  return { dia, min, enviados: out };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const { data: seg, error } = await db.from("app_segredos").select("chave,valor");
  if (error) return json({ erro: error.message }, 500);
  const S = Object.fromEntries((seg ?? []).map((x) => [x.chave, x.valor]));
  webpush.setVapidDetails(S.vapid_subject, S.vapid_public, S.vapid_private);

  if (req.headers.get("x-cron-secret") === S.cron_secret) return json(await lembretes());

  const token = req.headers.get("Authorization")?.replace(/^Bearer\s+/i, "");
  if (token) {
    const { data } = await db.auth.getUser(token);
    if (data?.user) {
      const n = await envia(data.user.id, {
        title: "Lembretes ativados",
        body: "É assim que o aviso de cada turno vai chegar.",
        tag: "teste",
        url: "./#hoje",
      });
      return json({ enviados: n });
    }
  }
  return json({ erro: "não autorizado" }, 401);
});
