/* Trainer for Arbiter's NNUE evaluation.

   Reads positions written by tools/datagen.js ("FEN | score | result" per line,
   score in centipawns from White's view, result 1, 0.5 or 0) and trains the
   network that arbiter-engine.js evaluates with:

     inputs   768 piece-square features, seen from each side (own pieces
              first), with black's board flipped vertically
     hidden   H accumulator units shared by both sides, SCReLU (clamp(x,0,1)^2)
     output   one of B buckets chosen by the number of pieces on the board:
              out = bias[b] + O[b][0..H) . us + O[b][H..2H) . them
              eval (centipawns, side to move) = out * 400

   Loss: (sigmoid(out) - target)^2 with
     target = lambda * sigmoid(score / 400) + (1 - lambda) * result
   Optimiser: Adam over mini-batches, threads with OpenMP.

   Build:  gcc -O3 -march=native -fopenmp -o train tools/nnue/train.c -lm
   Run:    ./train --out net.bin data/gen0/worker-0.txt data/gen0/worker-1.txt
   Options: --hidden 256 --buckets 8 --epochs 30 --lr 0.001 --batch 16384
            --lambda 0.75 --val 0.01 --init old.bin --seed 1 --drop 0.6,0.85
            --valfile held-out.txt (validation positions; repeatable)
            --mirror (also train on each position mirrored left to right)
            --wd 0 (decoupled weight decay per step, AdamW style)
            --residual (learn a correction to the classical evaluation, given
            as a fourth column by tools/nnue/annotate.js)
   With validation positions, the saved network is the epoch with the lowest
   validation loss; without, the last epoch.
   tools/nnue/pack.js turns net.bin into the JSON model the engine loads. */
#include <math.h>
#include <omp.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#define INPUTS 768
#define MAXP 32

typedef struct {
  uint8_t n, stm, result; /* result from White's view: 0, 1 (draw) or 2 */
  int16_t score;          /* White's view */
  int16_t base;           /* classical evaluation, White's view (residual nets) */
  uint8_t hasBase;
  uint8_t pc[MAXP];       /* colour * 6 + type (0..5: P N B R Q K) */
  uint8_t sq[MAXP];       /* 0 = a1 .. 63 = h8 */
} Pos;

static int H = 256, NB = 8, residual = 0;
static float *W, *Bh, *O, *OB;           /* parameters */
static float *mW, *vW, *mB, *vB, *mO, *vO, *mOB, *vOB; /* Adam moments */

static uint64_t rng_state = 88172645463325252ULL;
static uint64_t rng(void) { rng_state ^= rng_state << 13; rng_state ^= rng_state >> 7; rng_state ^= rng_state << 17; return rng_state; }
static float frand(void) { return (rng() >> 11) * (1.0 / 9007199254740992.0); }

static int parse_line(const char *line, Pos *p) {
  memset(p, 0, sizeof *p);
  int rank = 7, file = 0;
  const char *c = line;
  for (; *c && *c != ' '; c++) {
    if (*c == '/') { rank--; file = 0; continue; }
    if (*c >= '1' && *c <= '8') { file += *c - '0'; continue; }
    const char *types = "pnbrqk";
    char lower = *c | 32;
    const char *t = strchr(types, lower);
    if (!t || p->n >= MAXP || rank < 0 || file > 7) return 0;
    int colour = (*c >= 'a') ? 1 : 0;
    p->pc[p->n] = (uint8_t)(colour * 6 + (t - types));
    p->sq[p->n] = (uint8_t)(rank * 8 + file);
    p->n++; file++;
  }
  if (*c != ' ') return 0;
  c++;
  p->stm = (*c == 'b');
  const char *bar = strchr(c, '|');
  if (!bar) return 0;
  double score = strtod(bar + 1, NULL);
  const char *bar2 = strchr(bar + 1, '|');
  if (!bar2) return 0;
  double result = strtod(bar2 + 1, NULL);
  if (fabs(score) >= 3000) return 0;
  const char *bar3 = strchr(bar2 + 1, '|');
  if (bar3) { double b = strtod(bar3 + 1, NULL); p->base = (int16_t)lrint(b > 3000 ? 3000 : b < -3000 ? -3000 : b); p->hasBase = 1; }
  p->score = (int16_t)lrint(score);
  p->result = result > 0.75 ? 2 : result < 0.25 ? 0 : 1;
  return 1;
}

static inline int feature(int pc, int sq, int persp) {
  int colour = pc >= 6, type = pc % 6;
  int rel = persp ? (sq ^ 56) : sq;
  return (colour == persp ? 0 : 384) + type * 64 + rel;
}
static inline int bucket_of(int n) { int b = (n - 2) * NB / 31; return b < 0 ? 0 : b >= NB ? NB - 1 : b; }
static inline float sigmoid(float x) { return 1.0f / (1.0f + expf(-x)); }

/* Forward pass; fills acc (2H: side to move, then the other side) and returns out. */
static float forward(const Pos *p, float *acc) {
  float *us = acc, *them = acc + H;
  memcpy(us, Bh, H * sizeof(float));
  memcpy(them, Bh, H * sizeof(float));
  for (int k = 0; k < p->n; k++) {
    const float *wu = W + (size_t)feature(p->pc[k], p->sq[k], p->stm) * H;
    const float *wt = W + (size_t)feature(p->pc[k], p->sq[k], !p->stm) * H;
    for (int i = 0; i < H; i++) { us[i] += wu[i]; them[i] += wt[i]; }
  }
  int b = bucket_of(p->n);
  const float *o = O + (size_t)b * 2 * H;
  float out = OB[b];
  if (residual) out += (p->stm ? -p->base : p->base) / 400.0f;
  for (int i = 0; i < 2 * H; i++) {
    float x = acc[i]; x = x < 0 ? 0 : x > 1 ? 1 : x;
    out += o[i] * x * x;
  }
  return out;
}

static float target_of(const Pos *p, float lambda) {
  float s = p->stm ? -p->score : p->score;
  float r = p->result * 0.5f;
  if (p->stm) r = 1 - r;
  return lambda * sigmoid(s / 400.0f) + (1 - lambda) * r;
}

static void save(const char *path) {
  FILE *f = fopen(path, "wb");
  if (!f) { perror(path); exit(1); }
  fwrite(residual ? "ANR1" : "ANN1", 1, 4, f);
  int32_t hdr[2] = { H, NB };
  fwrite(hdr, sizeof hdr, 1, f);
  fwrite(W, sizeof(float), (size_t)INPUTS * H, f);
  fwrite(Bh, sizeof(float), H, f);
  fwrite(O, sizeof(float), (size_t)NB * 2 * H, f);
  fwrite(OB, sizeof(float), NB, f);
  fclose(f);
}
static void load(const char *path) {
  FILE *f = fopen(path, "rb");
  char magic[4]; int32_t hdr[2];
  if (!f || fread(magic, 1, 4, f) != 4 || memcmp(magic, residual ? "ANR1" : "ANN1", 4) || fread(hdr, sizeof hdr, 1, f) != 1 || hdr[0] != H || hdr[1] != NB) {
    fprintf(stderr, "cannot load %s with hidden %d buckets %d\n", path, H, NB); exit(1);
  }
  size_t ok = fread(W, sizeof(float), (size_t)INPUTS * H, f) + fread(Bh, sizeof(float), H, f) +
              fread(O, sizeof(float), (size_t)NB * 2 * H, f) + fread(OB, sizeof(float), NB, f);
  if (ok != (size_t)INPUTS * H + H + (size_t)NB * 2 * H + NB) { fprintf(stderr, "short file %s\n", path); exit(1); }
  fclose(f);
}

static float *zalloc(size_t n) { float *p = calloc(n, sizeof(float)); if (!p) { fprintf(stderr, "out of memory\n"); exit(1); } return p; }

static float weightDecay = 0;
static void adam(float *p, float *g, float *m, float *v, size_t n, float lr, float b1t, float b2t, int decay) {
  const float b1 = 0.9f, b2 = 0.999f, eps = 1e-8f, keep = decay ? 1 - lr * weightDecay : 1;
  #pragma omp parallel for schedule(static)
  for (size_t i = 0; i < n; i++) {
    m[i] = b1 * m[i] + (1 - b1) * g[i];
    v[i] = b2 * v[i] + (1 - b2) * g[i] * g[i];
    p[i] = p[i] * keep - lr * (m[i] / (1 - b1t)) / (sqrtf(v[i] / (1 - b2t)) + eps);
  }
}

static int load_file(const char *path, Pos **arr, size_t *n, size_t *cap) {
  char line[512];
  FILE *fp = fopen(path, "r");
  if (!fp) { perror(path); return 0; }
  while (fgets(line, sizeof line, fp)) {
    if (*n == *cap) { *cap *= 2; *arr = realloc(*arr, *cap * sizeof(Pos)); if (!*arr) { fprintf(stderr, "out of memory\n"); exit(1); } }
    /* Skip a partly written last line (a data file still being generated). */
    if (strchr(line, '\n') && parse_line(line, &(*arr)[*n])) (*n)++;
  }
  fclose(fp);
  return 1;
}

int main(int argc, char **argv) {
  const char *out = "net.bin", *init = NULL;
  int epochs = 30, batch = 16384;
  float lr0 = 0.001f, lambda = 0.75f, valShare = 0.01f, drop1 = 0.6f, drop2 = 0.85f;
  const char *files[4096], *valfiles[256]; int nfiles = 0, nvalfiles = 0, mirror = 0;
  for (int i = 1; i < argc; i++) {
    const char *a = argv[i];
    #define NEXT (i + 1 < argc ? argv[++i] : (fprintf(stderr, "missing value for %s\n", a), exit(1), ""))
    if (!strcmp(a, "--out")) out = NEXT;
    else if (!strcmp(a, "--hidden")) H = atoi(NEXT);
    else if (!strcmp(a, "--buckets")) NB = atoi(NEXT);
    else if (!strcmp(a, "--epochs")) epochs = atoi(NEXT);
    else if (!strcmp(a, "--lr")) lr0 = atof(NEXT);
    else if (!strcmp(a, "--batch")) batch = atoi(NEXT);
    else if (!strcmp(a, "--lambda")) lambda = atof(NEXT);
    else if (!strcmp(a, "--val")) valShare = atof(NEXT);
    else if (!strcmp(a, "--init")) init = NEXT;
    else if (!strcmp(a, "--valfile")) { if (nvalfiles < 256) valfiles[nvalfiles++] = NEXT; }
    else if (!strcmp(a, "--mirror")) mirror = 1;
    else if (!strcmp(a, "--residual")) residual = 1;
    else if (!strcmp(a, "--wd")) weightDecay = atof(NEXT);
    else if (!strcmp(a, "--seed")) rng_state ^= (uint64_t)atoll(NEXT) * 0x9E3779B97F4A7C15ULL;
    else if (!strcmp(a, "--drop")) { const char *d = NEXT; drop1 = atof(d); const char *c = strchr(d, ','); if (c) drop2 = atof(c + 1); }
    else if (a[0] == '-') { fprintf(stderr, "unknown option %s\n", a); return 1; }
    else if (nfiles < 4096) files[nfiles++] = a;
  }
  if (!nfiles) { fprintf(stderr, "usage: train [options] --out net.bin data.txt...\n"); return 1; }

  /* Load positions. */
  size_t cap = 1 << 20, n = 0, vcap = 1 << 16, nval = 0;
  Pos *data = malloc(cap * sizeof(Pos)), *val = malloc(vcap * sizeof(Pos));
  for (int f = 0; f < nvalfiles; f++) if (!load_file(valfiles[f], &val, &nval, &vcap)) return 1;
  for (int f = 0; f < nfiles; f++) {
    size_t first = n;
    if (!load_file(files[f], &data, &n, &cap)) return 1;
    /* The end of each file is the validation set. Files hold whole games in
       order, so validation positions come from games not trained on. */
    size_t take = (size_t)((n - first) * valShare);
    if (nval + take > vcap) { while (nval + take > vcap) vcap *= 2; val = realloc(val, vcap * sizeof(Pos)); if (!val) { fprintf(stderr, "out of memory\n"); return 1; } }
    memcpy(val + nval, data + n - take, take * sizeof(Pos));
    nval += take; n -= take;
  }
  if (mirror) {
    /* Mirror files a<->h. The network does not see castling rights, so the
       mirrored position is the same evaluation problem. */
    size_t orig = n;
    if (2 * n > cap) { cap = 2 * n; data = realloc(data, cap * sizeof(Pos)); if (!data) { fprintf(stderr, "out of memory\n"); return 1; } }
    for (size_t i = 0; i < orig; i++) { data[n] = data[i]; for (int k = 0; k < data[n].n; k++) data[n].sq[k] ^= 7; n++; }
  }
  if (residual) {
    size_t missing = 0;
    for (size_t i = 0; i < n; i++) missing += !data[i].hasBase;
    for (size_t i = 0; i < nval; i++) missing += !val[i].hasBase;
    if (missing) { fprintf(stderr, "--residual needs the classical evaluation as a fourth column (tools/nnue/annotate.js): %zu positions lack it\n", missing); return 1; }
  }
  size_t ntrain = n;
  printf("positions %zu (train %zu, validation %zu), hidden %d, buckets %d, threads %d\n", n + nval, ntrain, nval, H, NB, omp_get_max_threads());

  size_t nW = (size_t)INPUTS * H, nO = (size_t)NB * 2 * H;
  W = zalloc(nW); Bh = zalloc(H); O = zalloc(nO); OB = zalloc(NB);
  mW = zalloc(nW); vW = zalloc(nW); mB = zalloc(H); vB = zalloc(H); mO = zalloc(nO); vO = zalloc(nO); mOB = zalloc(NB); vOB = zalloc(NB);
  if (init) load(init);
  else {
    for (size_t i = 0; i < nW; i++) W[i] = (frand() * 2 - 1) * 0.12f;
    for (int i = 0; i < H; i++) Bh[i] = 0.1f;
    /* A residual network starts as exactly the classical evaluation. */
    for (size_t i = 0; i < nO; i++) O[i] = residual ? 0 : (frand() * 2 - 1) * 0.05f;
  }

  int threads = omp_get_max_threads();
  float **gW = malloc(threads * sizeof(float *)), **gB = malloc(threads * sizeof(float *)), **gO = malloc(threads * sizeof(float *)), **gOB = malloc(threads * sizeof(float *));
  double *lossT = calloc(threads, sizeof(double));
  for (int t = 0; t < threads; t++) { gW[t] = zalloc(nW); gB[t] = zalloc(H); gO[t] = zalloc(nO); gOB[t] = zalloc(NB); }
  size_t *order = malloc(ntrain * sizeof(size_t));
  for (size_t i = 0; i < ntrain; i++) order[i] = i;

  long step = 0;
  double bestVal = 1e9;
  float b1t = 1, b2t = 1;
  for (int epoch = 1; epoch <= epochs; epoch++) {
    clock_t c0 = clock(); double w0 = omp_get_wtime();
    float lr = lr0 * (epoch > epochs * drop2 ? 0.01f : epoch > epochs * drop1 ? 0.1f : 1.0f);
    for (size_t i = ntrain; i > 1; i--) { size_t j = rng() % i; size_t t = order[i - 1]; order[i - 1] = order[j]; order[j] = t; }
    double epochLoss = 0;
    for (size_t start = 0; start < ntrain; start += batch) {
      size_t end = start + batch < ntrain ? start + batch : ntrain, count = end - start;
      #pragma omp parallel
      {
        int t = omp_get_thread_num();
        float *gw = gW[t], *gb = gB[t], *go = gO[t], *gob = gOB[t];
        memset(gw, 0, nW * sizeof(float)); memset(gb, 0, H * sizeof(float));
        memset(go, 0, nO * sizeof(float)); memset(gob, 0, NB * sizeof(float));
        float *acc = malloc(2 * H * sizeof(float)), *dacc = malloc(2 * H * sizeof(float));
        double loss = 0;
        #pragma omp for schedule(static)
        for (size_t k = start; k < end; k++) {
          const Pos *p = &data[order[k]];
          float outv = forward(p, acc), pr = sigmoid(outv), tg = target_of(p, lambda);
          loss += (pr - tg) * (pr - tg);
          float g = 2 * (pr - tg) * pr * (1 - pr) / (float)count;
          int b = bucket_of(p->n);
          const float *o = O + (size_t)b * 2 * H;
          float *gob2 = go + (size_t)b * 2 * H;
          gob[b] += g;
          for (int i = 0; i < 2 * H; i++) {
            float x = acc[i];
            if (x <= 0 || x >= 1) { float c = x <= 0 ? 0 : 1; gob2[i] += g * c; dacc[i] = 0; }
            else { gob2[i] += g * x * x; dacc[i] = g * o[i] * 2 * x; }
          }
          for (int i = 0; i < H; i++) gb[i] += dacc[i] + dacc[H + i];
          for (int q = 0; q < p->n; q++) {
            float *wu = gw + (size_t)feature(p->pc[q], p->sq[q], p->stm) * H;
            float *wt = gw + (size_t)feature(p->pc[q], p->sq[q], !p->stm) * H;
            for (int i = 0; i < H; i++) { wu[i] += dacc[i]; wt[i] += dacc[H + i]; }
          }
        }
        lossT[t] = loss;
        free(acc); free(dacc);
      }
      for (int t = 0; t < threads; t++) epochLoss += lossT[t];
      /* Sum the per-thread gradients into thread 0's buffers. */
      #pragma omp parallel for schedule(static)
      for (size_t i = 0; i < nW; i++) for (int t = 1; t < threads; t++) gW[0][i] += gW[t][i];
      for (int t = 1; t < threads; t++) {
        for (int i = 0; i < H; i++) gB[0][i] += gB[t][i];
        for (size_t i = 0; i < nO; i++) gO[0][i] += gO[t][i];
        for (int i = 0; i < NB; i++) gOB[0][i] += gOB[t][i];
      }
      step++; b1t *= 0.9f; b2t *= 0.999f;
      adam(W, gW[0], mW, vW, nW, lr, b1t, b2t, 1);
      adam(Bh, gB[0], mB, vB, H, lr, b1t, b2t, 0);
      adam(O, gO[0], mO, vO, nO, lr, b1t, b2t, 1);
      adam(OB, gOB[0], mOB, vOB, NB, lr, b1t, b2t, 0);
    }
    /* Validation loss. */
    double vloss = 0;
    #pragma omp parallel reduction(+:vloss)
    {
      float *acc = malloc(2 * H * sizeof(float));
      #pragma omp for schedule(static)
      for (size_t k = 0; k < nval; k++) { float pr = sigmoid(forward(&val[k], acc)), tg = target_of(&val[k], lambda); vloss += (pr - tg) * (pr - tg); }
      free(acc);
    }
    double v = nval ? vloss / nval : 0.0;
    int better = !nval || v < bestVal;
    if (better) { bestVal = v; save(out); }
    printf("epoch %2d  lr %.6f  train %.6f  validation %.6f%s  (%.1fs)\n", epoch, lr, epochLoss / ntrain, v, better && nval ? " *" : "", omp_get_wtime() - w0);
    fflush(stdout);
    (void)c0;
  }
  return 0;
}
