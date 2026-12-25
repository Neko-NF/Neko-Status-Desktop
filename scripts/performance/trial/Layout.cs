using System;

namespace Neko.Interaction
{
    // Physical left, top, right, bottom. Coordinates never leave the collector.
    public static class TrialLayout
    {
        public static bool Accept(double[][] boxes, int dpi)
        {
            if (dpi <= 0 || boxes.Length != 8) return false;
            foreach (var box in boxes) {
                if (box.Length != 4 || !Array.TrueForAll(box, double.IsFinite) ||
                    box[0] >= box[2] || box[1] >= box[3]) return false;
            }
            // Client, work area, Back, Done, then four distinct radio buttons.
            for (int i = 2; i < boxes.Length; ++i) {
                var b = boxes[i];
                double minimum = 24 * (dpi / 96.0);
                if (b[2] - b[0] < minimum || b[3] - b[1] < minimum) return false;
                for (int j = 0; j < 2; ++j) {
                    var outer = boxes[j];
                    if (b[0] < outer[0] - 1 || b[1] < outer[1] - 1 ||
                        b[2] > outer[2] + 1 || b[3] > outer[3] + 1) return false;
                }
                if (i < 4) continue;
                if (b[1] < boxes[2][3] || b[3] > boxes[3][1]) return false;
                for (int j = 4; j < i; ++j) {
                    var a = boxes[j];
                    if (Math.Min(a[2], b[2]) - Math.Max(a[0], b[0]) > 1 &&
                        Math.Min(a[3], b[3]) - Math.Max(a[1], b[1]) > 1) return false;
                }
            }
            return true;
        }
    }
}
