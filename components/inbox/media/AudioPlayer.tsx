"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "@/hooks/i18n/useT";

import { Pause, Play } from "@/lib/ui/icons";
import { cn } from "@/lib/utils";

import { MediaUnavailable } from "./MediaUnavailable";
import { mediaSrc } from "./media-utils";

const RATES = [1, 1.5, 2] as const;

/**
 * C01 (CRM-audio-corrompido, 11/11): a rota devolve um link assinado que vale 1 h.
 * Com a conversa aberta há mais tempo, o Chrome pedia o resto do áudio com o link
 * vencido, levava 400 e a tela mostrava "Mídia indisponível". Agora o tocador pede
 * link novo ao tocar com link de mais de 50 min, quando trava com link velho e na
 * primeira falha de cada clique, e volta ao ponto onde estava.
 */
const LINK_VALE_MS = 50 * 60_000;
/** A rota da nota interna assina o link por 60 s. */
const LINK_DA_NOTA_VALE_MS = 45_000;

function fmt(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

interface Props {
  messageId: string;
  isOutbound: boolean;
  /** Fonte alternativa para mídia de NOTA interna (#1863, F3) — ver ImageMedia. */
  src?: string;
}

/** Player de voz estilo WhatsApp: play/pause, progresso seekável, tempo, 1x/1.5x/2x. */
export function AudioPlayer({ messageId, isOutbound, src }: Props) {
  const t = useT();
  const audioRef = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [duration, setDuration] = useState(0);
  const [current, setCurrent] = useState(0);
  const [rateIdx, setRateIdx] = useState(0);
  const [failed, setFailed] = useState(false);
  const [versao, setVersao] = useState(0);
  const carregadoEm = useRef(0);
  const tentouDeNovo = useRef(false);
  // O que o clique pediu; `el.paused` não diz isso depois de uma falha no meio.
  const querTocar = useRef(false);
  const retomar = useRef({ em: 0, tocar: false });

  const base = src ?? mediaSrc(messageId);
  const validade = src ? LINK_DA_NOTA_VALE_MS : LINK_VALE_MS;
  // `v` só muda a URL para o navegador buscar de novo; a rota ignora o parâmetro.
  const url = versao === 0 ? base : `${base}${base.includes("?") ? "&" : "?"}v=${versao}`;

  const linkNovo = useCallback((tocar: boolean) => {
    retomar.current = { em: audioRef.current?.currentTime ?? 0, tocar };
    carregadoEm.current = Date.now();
    setVersao((v) => v + 1);
  }, []);

  useEffect(() => {
    carregadoEm.current = Date.now();
    const el = audioRef.current;
    if (!el) return;
    const onTime = () => setCurrent(el.currentTime);
    const onMeta = () => setDuration(el.duration);
    const onEnded = () => {
      querTocar.current = false;
      setPlaying(false);
    };
    const onError = () => {
      if (tentouDeNovo.current) {
        setFailed(true);
        return;
      }
      tentouDeNovo.current = true;
      linkNovo(querTocar.current);
    };
    const onStalled = () => {
      if (Date.now() - carregadoEm.current > validade) linkNovo(querTocar.current);
    };
    el.addEventListener("timeupdate", onTime);
    el.addEventListener("loadedmetadata", onMeta);
    el.addEventListener("durationchange", onMeta);
    el.addEventListener("ended", onEnded);
    el.addEventListener("error", onError);
    el.addEventListener("stalled", onStalled);
    return () => {
      el.removeEventListener("timeupdate", onTime);
      el.removeEventListener("loadedmetadata", onMeta);
      el.removeEventListener("durationchange", onMeta);
      el.removeEventListener("ended", onEnded);
      el.removeEventListener("error", onError);
      el.removeEventListener("stalled", onStalled);
    };
  }, [linkNovo, validade]);

  // Com o link novo carregado, volta ao ponto onde estava e segue tocando se tocava.
  useEffect(() => {
    const el = audioRef.current;
    if (versao === 0 || !el) return;
    const { em, tocar } = retomar.current;
    const onMeta = () => {
      if (em > 0) el.currentTime = em;
      if (tocar)
        el.play().catch(() => {
          querTocar.current = false;
          setPlaying(false);
        });
    };
    el.addEventListener("loadedmetadata", onMeta, { once: true });
    return () => el.removeEventListener("loadedmetadata", onMeta);
  }, [versao]);

  if (failed) return <MediaUnavailable kind="Áudio" className="h-12 w-60" />;

  // ponytail: OGG streams report Infinity at loadedmetadata; self-heal when refined
  const safeDuration = Number.isFinite(duration) && duration > 0 ? duration : 0;

  const toggle = () => {
    const el = audioRef.current;
    if (!el) return;
    if (playing) {
      querTocar.current = false;
      el.pause();
      setPlaying(false);
    } else {
      querTocar.current = true;
      tentouDeNovo.current = false;
      if (Date.now() - carregadoEm.current > validade) linkNovo(true);
      else void el.play();
      setPlaying(true);
    }
  };

  const cycleRate = () => {
    const next = (rateIdx + 1) % RATES.length;
    setRateIdx(next);
    if (audioRef.current) audioRef.current.playbackRate = RATES[next]!;
  };

  const seek = (value: number) => {
    if (audioRef.current) audioRef.current.currentTime = value;
    setCurrent(value);
  };

  return (
    <div className="flex w-60 items-center gap-2 py-1">
      <audio ref={audioRef} src={url} preload="metadata" />
      <button
        type="button"
        aria-label={playing ? t("Pausar áudio") : t("Reproduzir áudio")}
        onClick={toggle}
        className={cn(
          "flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition-colors",
          isOutbound
            ? "bg-primary-foreground/20 text-primary-foreground hover:bg-primary-foreground/30"
            : "bg-primary/10 text-primary hover:bg-primary/20",
        )}
      >
        {playing ? (
          <Pause size={16} weight="fill" aria-hidden />
        ) : (
          <Play size={16} weight="fill" aria-hidden />
        )}
      </button>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <input
          type="range"
          aria-label={t("Progresso do áudio")}
          aria-valuetext={`${fmt(current)} ${t("de")} ${fmt(safeDuration)}`}
          min="0"
          max={String(safeDuration || 1)}
          step="0.1"
          value={current}
          onChange={(e) => seek(Number(e.target.value))}
          className="h-1 w-full cursor-pointer accent-current"
        />
        <span className="text-[10px] tabular-nums opacity-70">
          {fmt(current)} / {fmt(safeDuration)}
        </span>
      </div>
      <button
        type="button"
        aria-label={`${t("Velocidade de reprodução")}: ${RATES[rateIdx]}x`}
        onClick={cycleRate}
        className={cn(
          "shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold tabular-nums transition-colors",
          isOutbound
            ? "bg-primary-foreground/20 text-primary-foreground"
            : "bg-primary/10 text-primary",
        )}
      >
        {RATES[rateIdx]}x
      </button>
    </div>
  );
}
