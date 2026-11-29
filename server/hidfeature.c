/* Set Elgato gen2 key brightness. HID feature reports need ioctl. */
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <linux/hidraw.h>
#include <sys/ioctl.h>

int main(int argc, char **argv) {
  if (argc < 2) return 2;
  int fd = open(argv[1], O_RDWR);
  if (fd < 0) {
    perror("open");
    return 1;
  }
  int percent = argc > 2 ? atoi(argv[2]) : 100;
  if (percent < 1) percent = 1;
  if (percent > 100) percent = 100;
  unsigned char data[32];
  memset(data, 0, sizeof data);
  data[0] = 0x03;
  data[1] = 0x08;
  data[2] = (unsigned char)percent;
  if (ioctl(fd, HIDIOCSFEATURE(32), data) < 0) {
    perror("brightness");
    close(fd);
    return 1;
  }
  unsigned char ver[32];
  memset(ver, 0, sizeof ver);
  ver[0] = 0x05;
  if (ioctl(fd, HIDIOCGFEATURE(32), ver) >= 0) {
    int len = ver[1];
    if (len > 0 && len < 24) fwrite(ver + 6, 1, (size_t)len, stdout);
  }
  fputc('\n', stdout);
  close(fd);
  return 0;
}
