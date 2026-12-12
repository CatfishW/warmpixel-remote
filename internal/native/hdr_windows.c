#include "wpr_hdr_windows.h"
#include "wpr_windows.h"
#include <d3dcompiler.h>

typedef HRESULT(WINAPI *compile_fn)(LPCVOID, SIZE_T, LPCSTR,
                                    const D3D_SHADER_MACRO *, ID3DInclude *,
                                    LPCSTR, LPCSTR, UINT, UINT, ID3DBlob **,
                                    ID3DBlob **);

struct wpr_hdr_pass {
  ID3D11Texture2D *input;
  ID3D11ShaderResourceView *srv;
  ID3D11RenderTargetView *rtv;
  ID3D11VertexShader *vs;
  ID3D11PixelShader *ps;
  ID3D11Buffer *constants;
  D3D11_VIEWPORT viewport;
};

// scRGB uses linear BT.709 primaries and 1.0 = 80 cd/m². Divide out the
// monitor's Windows SDR-white setting so normal SDR desktop pixels (0.0..1.0)
// pass through 1:1 with exact white (255/255), while true HDR highlights above
// 1.0 roll off smoothly via a soft Reinhard shoulder without channel-clip hue shifts.
static const char shader[] =
    "cbuffer Color : register(b0) { float invWhite; float3 padding; };\n"
    "Texture2D<float4> desktop : register(t0);\n"
    "float4 vs(uint id : SV_VertexID) : SV_Position {\n"
    "  return float4(id == 1 ? 3 : -1, id == 2 ? -3 : 1, 0, 1);\n"
    "}\n"
    "float4 ps(float4 pos : SV_Position) : SV_Target {\n"
    "  float3 rgb = max(desktop.Load(int3(int2(pos.xy), 0)).rgb, 0) * "
    "invWhite;\n"
    "  float peak = max(rgb.r, max(rgb.g, rgb.b));\n"
    "  if (peak > 1.0) {\n"
    "    float above = peak - 1.0;\n"
    "    float shoulder = above / (above + 1.5);\n"
    "    rgb = lerp(rgb / peak, float3(1.0, 1.0, 1.0), shoulder);\n"
    "  }\n"
    "  float3 gamma = 1.055 * pow(rgb, 1.0/2.4) - 0.055;\n"
    "  return float4(saturate(lerp(rgb * 12.92, gamma, step(0.0031308, rgb))), "
    "1);\n"
    "}\n";

void wpr_hdr_free(wpr_hdr_pass *p) {
  if (!p)
    return;
  if (p->constants)
    ID3D11Buffer_Release(p->constants);
  if (p->ps)
    ID3D11PixelShader_Release(p->ps);
  if (p->vs)
    ID3D11VertexShader_Release(p->vs);
  if (p->rtv)
    ID3D11RenderTargetView_Release(p->rtv);
  if (p->srv)
    ID3D11ShaderResourceView_Release(p->srv);
  if (p->input)
    ID3D11Texture2D_Release(p->input);
  free(p);
}

wpr_hdr_pass *wpr_hdr_new(ID3D11Device *device, ID3D11Texture2D *sdr) {
  compile_fn compile =
      (compile_fn)(void *)wpr_sys_proc(L"d3dcompiler_47.dll", "D3DCompile");
  if (!compile || ID3D11Device_GetFeatureLevel(device) < D3D_FEATURE_LEVEL_10_0)
    return NULL;
  wpr_hdr_pass *p = calloc(1, sizeof(*p));
  if (!p)
    return NULL;
  D3D11_TEXTURE2D_DESC texture;
  ID3D11Texture2D_GetDesc(sdr, &texture);
  p->viewport.Width = (float)texture.Width;
  p->viewport.Height = (float)texture.Height;
  p->viewport.MaxDepth = 1.f;
  texture.Format = DXGI_FORMAT_R16G16B16A16_FLOAT;
  texture.BindFlags = D3D11_BIND_SHADER_RESOURCE;
  HRESULT hr = ID3D11Device_CreateTexture2D(device, &texture, NULL, &p->input);
  if (SUCCEEDED(hr))
    hr = ID3D11Device_CreateShaderResourceView(
        device, (ID3D11Resource *)p->input, NULL, &p->srv);
  if (SUCCEEDED(hr))
    hr = ID3D11Device_CreateRenderTargetView(device, (ID3D11Resource *)sdr,
                                             NULL, &p->rtv);
  D3D11_BUFFER_DESC cb = {0};
  cb.ByteWidth = 16;
  cb.Usage = D3D11_USAGE_DEFAULT;
  cb.BindFlags = D3D11_BIND_CONSTANT_BUFFER;
  if (SUCCEEDED(hr))
    hr = ID3D11Device_CreateBuffer(device, &cb, NULL, &p->constants);
  ID3DBlob *bytecode = NULL;
  if (SUCCEEDED(hr))
    hr = compile(shader, sizeof(shader) - 1, NULL, NULL, NULL, "vs", "vs_4_0",
                 D3DCOMPILE_OPTIMIZATION_LEVEL3, 0, &bytecode, NULL);
  if (SUCCEEDED(hr))
    hr = ID3D11Device_CreateVertexShader(
        device, ID3D10Blob_GetBufferPointer(bytecode),
        ID3D10Blob_GetBufferSize(bytecode), NULL, &p->vs);
  if (bytecode) {
    ID3D10Blob_Release(bytecode);
    bytecode = NULL;
  }
  if (SUCCEEDED(hr))
    hr = compile(shader, sizeof(shader) - 1, NULL, NULL, NULL, "ps", "ps_4_0",
                 D3DCOMPILE_OPTIMIZATION_LEVEL3, 0, &bytecode, NULL);
  if (SUCCEEDED(hr))
    hr = ID3D11Device_CreatePixelShader(
        device, ID3D10Blob_GetBufferPointer(bytecode),
        ID3D10Blob_GetBufferSize(bytecode), NULL, &p->ps);
  if (bytecode)
    ID3D10Blob_Release(bytecode);
  if (FAILED(hr)) {
    wpr_hdr_free(p);
    return NULL;
  }
  return p;
}

void wpr_hdr_draw(wpr_hdr_pass *p, ID3D11DeviceContext *ctx,
                  ID3D11Texture2D *fp16, float white_scale) {
  const float constants[4] = {1.f / white_scale, 0, 0, 0};
  ID3D11DeviceContext_CopyResource(ctx, (ID3D11Resource *)p->input,
                                   (ID3D11Resource *)fp16);
  ID3D11DeviceContext_UpdateSubresource(ctx, (ID3D11Resource *)p->constants, 0,
                                        NULL, constants, 0, 0);
  ID3D11DeviceContext_RSSetViewports(ctx, 1, &p->viewport);
  ID3D11DeviceContext_RSSetState(ctx, NULL);
  ID3D11DeviceContext_OMSetBlendState(ctx, NULL, NULL, 0xffffffff);
  ID3D11DeviceContext_OMSetRenderTargets(ctx, 1, &p->rtv, NULL);
  ID3D11DeviceContext_IASetInputLayout(ctx, NULL);
  ID3D11DeviceContext_IASetPrimitiveTopology(
      ctx, D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
  ID3D11DeviceContext_VSSetShader(ctx, p->vs, NULL, 0);
  ID3D11DeviceContext_PSSetShader(ctx, p->ps, NULL, 0);
  ID3D11DeviceContext_PSSetConstantBuffers(ctx, 0, 1, &p->constants);
  ID3D11DeviceContext_PSSetShaderResources(ctx, 0, 1, &p->srv);
  ID3D11DeviceContext_Draw(ctx, 3, 0);
  ID3D11ShaderResourceView *clear = NULL;
  ID3D11DeviceContext_PSSetShaderResources(ctx, 0, 1, &clear);
  ID3D11DeviceContext_OMSetRenderTargets(ctx, 0, NULL, NULL);
}
