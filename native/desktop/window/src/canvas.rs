//! Production and regression captures use one rasterizer and texture lifetime.
//! Only the OS surface differs. There is no background render loop.
use egui::{Context, FullOutput, PlatformOutput, ViewportId};
use egui_software_backend::{BufferMutRef, ColorFieldOrder, EguiSoftwareRender};
use std::time::Duration;

pub struct Canvas(EguiSoftwareRender);
impl Canvas {
    pub fn new() -> Self {
        Self(EguiSoftwareRender::new(ColorFieldOrder::Bgra).with_caching(true))
    }

    pub fn paint(
        &mut self,
        ctx: &Context,
        output: FullOutput,
        buffer: &mut [u32],
        size: [usize; 2],
    ) -> (PlatformOutput, Duration) {
        let repaint = output
            .viewport_output
            .get(&ViewportId::ROOT)
            .map_or(Duration::MAX, |o| o.repaint_delay);
        let geometry = ctx.tessellate(output.shapes, output.pixels_per_point);
        self.0.render(
            &mut BufferMutRef::new(bytemuck::cast_slice_mut(buffer), size[0], size[1]),
            &geometry,
            &output.textures_delta,
            output.pixels_per_point,
        );
        (output.platform_output, repaint)
    }
}
