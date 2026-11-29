/* Reads libsrt counters from the same caller socket ffmpeg already opened. */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>
#include <srt/srt.h>

static int (*real_connect)(SRTSOCKET, const struct sockaddr *, int);
static volatile int watched = -1;
static pthread_once_t once = PTHREAD_ONCE_INIT;

static void *stats_loop(void *arg) {
  uint64_t prev_bytes = 0;
  int64_t prev_ms = 0;
  int have_prev = 0;
  (void)arg;
  for (;;) {
    sleep(1);
    SRTSOCKET u = watched;
    if (u < 0) continue;
    SRT_TRACEBSTATS s;
    memset(&s, 0, sizeof s);
    if (srt_bistats(u, &s, 0, 0) == SRT_ERROR) continue;
    double rate = 0;
    if (have_prev && s.msTimeStamp > prev_ms && s.byteRecvTotal >= prev_bytes) {
      double sec = (double)(s.msTimeStamp - prev_ms) / 1000.0;
      if (sec > 0.2) rate = (double)(s.byteRecvTotal - prev_bytes) * 8.0 / sec / 1000000.0;
    }
    prev_bytes = s.byteRecvTotal;
    prev_ms = s.msTimeStamp;
    have_prev = 1;
    double bw = s.mbpsBandwidth > 0 ? s.mbpsBandwidth : 0;
    fprintf(stderr,
            "SRTSTAT rtt=%.3f recv=%lld lost=%d drop=%d retrans=%d rate=%.3f bw=%.3f time=%lld\n",
            s.msRTT,
            (long long)s.pktRecvTotal,
            s.pktRcvLossTotal,
            s.pktRcvDropTotal,
            s.pktRcvRetrans,
            rate,
            bw,
            (long long)s.msTimeStamp);
    fflush(stderr);
  }
  return NULL;
}

static void start_thread(void) {
  pthread_t thread;
  pthread_create(&thread, NULL, stats_loop, NULL);
  pthread_detach(thread);
}

int srt_connect(SRTSOCKET u, const struct sockaddr *name, int namelen) {
  if (!real_connect) real_connect = dlsym(RTLD_NEXT, "srt_connect");
  int rc = real_connect(u, name, namelen);
  watched = u;
  pthread_once(&once, start_thread);
  return rc;
}
