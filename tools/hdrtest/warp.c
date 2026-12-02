// Calibration of the exact shader shipped in the Windows host, on D3D11 WARP.
#include "wpr_hdr_windows.h"
#include "wpr_windows.h"
#include <math.h>

FARPROC wpr_sys_proc(const wchar_t *dll, const char *name) {
  static HMODULE compiler;
  if (!compiler)
    compiler = LoadLibraryExW(dll, NULL, LOAD_LIBRARY_SEARCH_SYSTEM32);
  return compiler ? GetProcAddress(compiler, name) : NULL;
}

static int expected(float light, float white) {
  double x = light / white;
  if (x > .75)
    x = .75 + .25 * (x - .75) / (x - .75 + .25);
  double gamma = x <= .0031308 ? 12.92 * x : 1.055 * pow(x, 1. / 2.4) - .055;
  return (int)(gamma * 255. + .5);
}
#define CHECK(call)                                                            \
  do {                                                                         \
    HRESULT result = (call);                                                   \
    if (FAILED(result)) {                                                      \
      fprintf(stderr, "%s: %08lx\n", #call, (unsigned long)result);            \
      return 1;                                                                \
    }                                                                          \
  } while (0)

int main(void) {
  const uint16_t half[] = {0, 0x3400, 0x3800, 0x3c00, 0x4000, 0x4400, 0x4800};
  const float linear[] = {0, .25, .5, 1, 2, 4, 8};
  enum { width = 8, height = 2 };
  uint16_t pixels[width * height * 4];
  for (int n = 0; n < width * height; n++) {
    int j = n % width;
    for (int c = 0; c < 3; c++)
      pixels[n * 4 + c] = j == 7 ? (c == 0 ? 0x4000 : 0) : half[j];
    pixels[n * 4 + 3] = 0x3c00;
  }
  ID3D11Device *device = NULL;
  ID3D11DeviceContext *ctx = NULL;
  CHECK(D3D11CreateDevice(NULL, D3D_DRIVER_TYPE_WARP, NULL,
                          D3D11_CREATE_DEVICE_BGRA_SUPPORT, NULL, 0,
                          D3D11_SDK_VERSION, &device, NULL, &ctx));
  D3D11_TEXTURE2D_DESC desc = {0};
  desc.Width = width;
  desc.Height = height;
  desc.MipLevels = desc.ArraySize = desc.SampleDesc.Count = 1;
  desc.Format = DXGI_FORMAT_R16G16B16A16_FLOAT;
  D3D11_SUBRESOURCE_DATA init = {pixels, width * 8, 0};
  ID3D11Texture2D *hdr, *sdr, *readback;
  CHECK(ID3D11Device_CreateTexture2D(device, &desc, &init, &hdr));
  desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
  desc.BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE;
  CHECK(ID3D11Device_CreateTexture2D(device, &desc, NULL, &sdr));
  desc.Usage = D3D11_USAGE_STAGING;
  desc.BindFlags = 0;
  desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
  CHECK(ID3D11Device_CreateTexture2D(device, &desc, NULL, &readback));
  wpr_hdr_pass *pass = wpr_hdr_new(device, sdr);
  if (!pass) {
    fputs("shader initialization failed\n", stderr);
    return 1;
  }
  for (int white = 1; white <= 4; white *= 2) {
    wpr_hdr_draw(pass, ctx, hdr, (float)white);
    ID3D11DeviceContext_CopyResource(ctx, (ID3D11Resource *)readback,
                                     (ID3D11Resource *)sdr);
    D3D11_MAPPED_SUBRESOURCE map;
    CHECK(ID3D11DeviceContext_Map(ctx, (ID3D11Resource *)readback, 0,
                                  D3D11_MAP_READ, 0, &map));
    for (int y = 0; y < height; y++) {
      const uint8_t *row = (const uint8_t *)map.pData + y * map.RowPitch;
      for (int x = 0; x < width; x++) {
        for (int c = 0; c < 3; c++) {
          int target =
              expected(x == 7 ? (c == 2 ? 2.f : 0.f) : linear[x], (float)white);
          if (abs(row[4 * x + c] - target) > 1) {
            fprintf(stderr, "white=%d x=%d channel=%d actual=%d expected=%d\n",
                    white, x, c, row[4 * x + c], target);
            return 1;
          }
        }
        if (row[4 * x + 3] != 255)
          return 1;
      }
    }
    printf(
        "SDR white %d nits: black %d, desktop white %d, 640-nit highlight %d\n",
        white * 80, ((uint8_t *)map.pData)[0],
        ((uint8_t *)map.pData)[(white == 1   ? 3
                                : white == 2 ? 4
                                             : 5) *
                               4],
        ((uint8_t *)map.pData)[24]);
    ID3D11DeviceContext_Unmap(ctx, (ID3D11Resource *)readback, 0);
  }
  wpr_hdr_free(pass);
  ID3D11Texture2D_Release(readback);
  ID3D11Texture2D_Release(sdr);
  ID3D11Texture2D_Release(hdr);
  ID3D11DeviceContext_ClearState(ctx);
  ID3D11DeviceContext_Release(ctx);
  ID3D11Device_Release(device);
  return 0;
}
