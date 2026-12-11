// The Go processing back end: a WebSocket server that runs voicesu's
// per-frame pipeline (dsp.go) for the browser's analysis worker.
//
//   go run . [-addr localhost:8090] [-any-origin]
//
// Protocol, one connection per page:
//   client -> server  text   {"type":"config","sr":11025,"order":13,"minF":150,"maxF":5000,"maxBw":500}
//                     binary [seq uint32][n uint32][n float64], little-endian: one analysis frame
//   server -> client  text   {"seq","rms","f0","clarity","ok","gain","a","formants":[[freq,bw]...],"us"}
//
// `us` is the time the analysis took on the server, in microseconds, so a
// client can split its round trip into compute and transport.

package main

import (
	"encoding/binary"
	"encoding/json"
	"flag"
	"log"
	"math"
	"net/http"
	"net/url"
	"time"

	"github.com/gorilla/websocket"
)

type config struct {
	Type  string  `json:"type"`
	SR    float64 `json:"sr"`
	Order int     `json:"order"`
	MinF  float64 `json:"minF"`
	MaxF  float64 `json:"maxF"`
	MaxBW float64 `json:"maxBw"`
}

type reply struct {
	Seq      uint32       `json:"seq"`
	RMS      float64      `json:"rms"`
	F0       float64      `json:"f0"`
	Clarity  float64      `json:"clarity"`
	OK       bool         `json:"ok"`
	Gain     float64      `json:"gain"`
	A        []float64    `json:"a"`
	Formants [][2]float64 `json:"formants"`
	US       float64      `json:"us"`
}

const maxFrame = 4096

func main() {
	addr := flag.String("addr", "localhost:8090", "listen address")
	anyOrigin := flag.Bool("any-origin", false, "accept pages from any origin, not just localhost (for tests over a network)")
	flag.Parse()

	upgrader := websocket.Upgrader{
		CheckOrigin: func(r *http.Request) bool {
			origin := r.Header.Get("Origin")
			if origin == "" || *anyOrigin {
				return true
			}
			u, err := url.Parse(origin)
			return err == nil && (u.Hostname() == "localhost" || u.Hostname() == "127.0.0.1")
		},
	}

	http.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		go serve(conn)
	})
	log.Printf("voicesu Go back end on ws://%s", *addr)
	log.Fatal(http.ListenAndServe(*addr, nil))
}

func serve(conn *websocket.Conn) {
	defer conn.Close()
	cfg := config{SR: 11025, Order: 13, MinF: 150, MaxF: 5000, MaxBW: 500}
	var an Analyzer
	x := make([]float64, 0, maxFrame)
	for {
		kind, data, err := conn.ReadMessage()
		if err != nil {
			return
		}
		if kind == websocket.TextMessage {
			if err := json.Unmarshal(data, &cfg); err != nil {
				log.Printf("bad config: %v", err)
			}
			continue
		}
		if len(data) < 8 {
			continue
		}
		seq := binary.LittleEndian.Uint32(data[0:4])
		n := int(binary.LittleEndian.Uint32(data[4:8]))
		if n > maxFrame || len(data) < 8+8*n {
			continue
		}
		x = x[:n]
		for i := 0; i < n; i++ {
			x[i] = math.Float64frombits(binary.LittleEndian.Uint64(data[8+8*i:]))
		}

		t0 := time.Now()
		v := Voice(x, cfg.SR)
		res := an.Formants(x, cfg.SR, Settings{Order: cfg.Order, MinF: cfg.MinF, MaxF: cfg.MaxF, MaxBW: cfg.MaxBW})
		us := float64(time.Since(t0).Nanoseconds()) / 1000

		out := reply{Seq: seq, RMS: v.RMS, F0: v.F0, Clarity: v.Clarity, OK: res.OK, Gain: res.Gain,
			A: res.A, Formants: make([][2]float64, len(res.Formants)), US: us}
		if out.A == nil {
			out.A = []float64{}
		}
		for i, f := range res.Formants {
			out.Formants[i] = [2]float64{f.Freq, f.BW}
		}
		msg, _ := json.Marshal(out)
		if err := conn.WriteMessage(websocket.TextMessage, msg); err != nil {
			return
		}
	}
}
