# OpenTV on Olares

This branch ports the Olares Router and FlowStudio generation changes to the upstream OpenTV provider layout. It reuses the Local H3 external server settings. Building this branch does not update an existing Olares marketplace installation.

## Connect

1. Enable the desired FlowStudio scenes in Olares Router. Confirm the OpenTV server can access the Router API using a Router API key without a browser login.
2. Open Settings, Local MiniMax H3, External Server. Choose the SGLang preset and replace the URL with `https://router.<your-name>.olares.cn/v1` or the corresponding `.olares.com` URL. This replaces the existing Local H3 connection. Record the previous settings if you plan to switch back.
3. Enter the key in the API key field and choose Test & Connect. The server detects the Router hostname and reads `GET /v1/models`. Select the desired scene by name in an image or video node. Scene IDs come from the current installation.

The connection requires a build with Local H3 settings enabled. Other hosts continue to use their configured engine. Use a dedicated Router key and keep it out of source control.

## Supported workflows

| Scene | Input | Router request |
| --- | --- | --- |
| Qwen-Image | Text and aspect ratio | Async image generation with labeled aspect ratio and megapixels |
| Z-Image Turbo and FLUX.2 Dev | Text and aspect ratio | Async image generation with text and pixel size |
| MiniMax H3 Reference to Audio-Video | Prompt and 1 to 3 reference images | Video edit with 24 fps, 2 to 15 seconds, 480p or 720p |

For a smoke test, generate a portrait image at 9:16, then connect the result to an H3 image-to-video node and request five seconds at 720p. Confirm both results open in OpenTV. The workflow determines the final dimensions. Some FLUX.2 workflows can return a square image even when a portrait size was requested.

The adapter polls jobs for up to 30 minutes and downloads media from the same Router origin. Authentication redirects and external output hosts are rejected. Cancelling a local request stops polling. A submitted job may continue on the server.

The patch covers model discovery and generation. It leaves project editing, persistence and the browser export UI unchanged.

## Offline verification

Run `node --experimental-strip-types --test tests/olares.test.ts` after installing repository dependencies. The tests simulate the Router responses and require no GPU or API key.
