#!/usr/bin/env bash
# Emulação de rede apenas para o tráfego da porta do WebSocket (padrão 8080).
#
# uso:  sudo ./netem.sh prep                       # 1x, ANTES de abrir servidor e navegadores
#       sudo ./netem.sh apply "<opcoes netem>" [taxa_kbit]
#       sudo ./netem.sh clear                      # remove o cenário
#       sudo ./netem.sh show
#       sudo ./netem.sh restore                    # ao terminar (volta o MTU da lo)
#
# ex.:  sudo ./netem.sh apply "delay 100ms 30ms loss 3%" 1500
#
# Variáveis: DEV (padrão lo), PORT (padrão 8080)
# Em loopback o atraso vale POR SENTIDO (cliente->servidor e servidor->cliente),
# então o RTT é o dobro do atraso configurado.
set -euo pipefail

DEV="${DEV:-lo}"
PORT="${PORT:-8080}"

clear_rules() {
  tc qdisc del dev "$DEV" root 2>/dev/null || true
}

apply_rules() {
  local netem_opts="$1" rate="${2:-}"
  clear_rules
  tc qdisc add dev "$DEV" root handle 1: prio bands 3 priomap 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0
  # 1:2 = subida (cliente->servidor, dport)   1:3 = descida (servidor->cliente, sport)
  local band h
  for band in 2 3; do
    h=$((band * 10))                      # handles 20: e 30:
    # shellcheck disable=SC2086
    tc qdisc add dev "$DEV" parent 1:$band handle $h: netem $netem_opts
    if [ -n "$rate" ]; then
      tc qdisc add dev "$DEV" parent $h: handle $((h + 1)): tbf rate "${rate}kbit" burst 32kbit latency 400ms
    fi
  done
  local prio=1
  for proto in ip ipv6; do
    m=ip; [ "$proto" = ipv6 ] && m=ip6
    tc filter add dev "$DEV" protocol "$proto" parent 1:0 prio "$prio" u32 match "$m" dport "$PORT" 0xffff flowid 1:2
    tc filter add dev "$DEV" protocol "$proto" parent 1:0 prio "$prio" u32 match "$m" sport "$PORT" 0xffff flowid 1:3
    prio=$((prio + 1))
  done
}

case "${1:-}" in
  prep)    [ "$DEV" = lo ] && ip link set lo mtu 1500; echo "MTU de $DEV = 1500" ;;
  restore) clear_rules; [ "$DEV" = lo ] && ip link set lo mtu 65536; echo "restaurado" ;;
  apply)   apply_rules "${2:?faltou as opcoes do netem}" "${3:-}" ;;
  clear)   clear_rules ;;
  show)    tc -s qdisc show dev "$DEV"; tc filter show dev "$DEV" ;;
  *)       sed -n '2,15p' "$0"; exit 1 ;;
esac