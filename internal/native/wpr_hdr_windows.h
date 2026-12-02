// FP16 scRGB desktop -> 8-bit SDR desktop, before cursor composition and NV12.
#ifndef WPR_HDR_WINDOWS_H
#define WPR_HDR_WINDOWS_H
#ifndef COBJMACROS
#define COBJMACROS
#endif
#ifndef CINTERFACE
#define CINTERFACE
#endif
#include <d3d11.h>
typedef struct wpr_hdr_pass wpr_hdr_pass;
wpr_hdr_pass *wpr_hdr_new(ID3D11Device *device, ID3D11Texture2D *sdr);
void wpr_hdr_draw(wpr_hdr_pass *pass, ID3D11DeviceContext *ctx,
                  ID3D11Texture2D *fp16, float white_scale);
void wpr_hdr_free(wpr_hdr_pass *pass);
#endif
