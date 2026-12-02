#include <X11/Xlib.h>
#include <stdlib.h>
#include <time.h>
int main() {
  Display *d = XOpenDisplay(NULL);
  if (!d)
    return 1;
  int width = DisplayWidth(d, 0), height = DisplayHeight(d, 0);
  Window win = XCreateSimpleWindow(d, DefaultRootWindow(d), 0, 0, width, height,
                                   0, 0, 0);
  XMapWindow(d, win);
  Pixmap p =
      XCreatePixmap(d, win, width, height, DefaultDepth(d, DefaultScreen(d)));
  GC g = XCreateGC(d, win, 0, 0);
  struct timespec next;
  clock_gettime(CLOCK_MONOTONIC, &next);
  for (int n = 0;; n++) {
    XSetForeground(d, g, 0x182330);
    XFillRectangle(d, p, g, 0, 0, width, height);
    for (int i = 0; i < 64; i++) {
      XSetForeground(d, g, ((i * 2091 + 0x467732) & 0xffffff));
      XFillRectangle(d, p, g, (i * 131 + n * (i % 4 + 2)) % (width + 150) - 150,
                     (i * 67 + n) % (height + 115) - 115, 150, 115);
    }
    XCopyArea(d, p, win, g, 0, 0, width, height, 0, 0);
    XFlush(d);
    next.tv_nsec += (getenv("HIGH_HZ") ? 8333333 : 16666667);
    if (next.tv_nsec >= 1000000000) {
      next.tv_sec++;
      next.tv_nsec -= 1000000000;
    }
    clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &next, NULL);
  }
}
