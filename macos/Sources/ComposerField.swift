import AppKit
import SwiftUI

/// The chat composer's text box. It grows with its text up to `maxLines`,
/// then scrolls, so a long pasted message can still be read and edited.
/// Return sends; Shift-Return or Option-Return starts a new line.
struct ComposerField: NSViewRepresentable {
    @Binding var text: String
    @Binding var isFocused: Bool
    var font: NSFont = .systemFont(ofSize: 13)
    var maxLines = 8
    var onSubmit: () -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeNSView(context: Context) -> NSScrollView {
        // TextKit 1 on both sides, so the measured height in sizeThatFits
        // matches what the text view lays out
        let textView = NSTextView(usingTextLayoutManager: false)
        textView.delegate = context.coordinator
        textView.font = font
        textView.textColor = .labelColor
        textView.string = text
        textView.isRichText = false
        textView.importsGraphics = false
        textView.allowsUndo = true
        textView.drawsBackground = false
        textView.isAutomaticQuoteSubstitutionEnabled = false
        textView.isAutomaticDashSubstitutionEnabled = false
        textView.isAutomaticTextReplacementEnabled = false
        textView.textContainerInset = .zero
        textView.textContainer?.lineFragmentPadding = 0
        textView.textContainer?.widthTracksTextView = true
        textView.isVerticallyResizable = true
        textView.isHorizontallyResizable = false
        textView.autoresizingMask = [.width]
        textView.minSize = .zero
        textView.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: .greatestFiniteMagnitude)

        let scroll = NSScrollView()
        scroll.drawsBackground = false
        scroll.borderType = .noBorder
        scroll.hasVerticalScroller = true
        scroll.hasHorizontalScroller = false
        scroll.autohidesScrollers = true
        scroll.documentView = textView
        return scroll
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {
        context.coordinator.parent = self
        guard let textView = scroll.documentView as? NSTextView else { return }
        if textView.string != text {
            textView.string = text
        }
        if textView.font != font { textView.font = font }
        if isFocused, let window = scroll.window, window.firstResponder !== textView {
            DispatchQueue.main.async { window.makeFirstResponder(textView) }
        }
    }

    /// One line when empty, the text's height while it fits in `maxLines`,
    /// then `maxLines` tall with the rest scrolling.
    func sizeThatFits(_ proposal: ProposedViewSize, nsView: NSScrollView, context: Context) -> CGSize? {
        let width = proposal.width ?? 240
        let line = context.coordinator.layout.defaultLineHeight(for: font)
        let height = min(max(context.coordinator.measure(text, font: font, width: width), line), line * CGFloat(maxLines))
        return CGSize(width: width, height: ceil(height))
    }

    @MainActor
    final class Coordinator: NSObject, NSTextViewDelegate {
        var parent: ComposerField
        let layout = NSLayoutManager()
        private let storage = NSTextStorage()
        private let container = NSTextContainer()

        init(_ parent: ComposerField) {
            self.parent = parent
            container.lineFragmentPadding = 0
            layout.addTextContainer(container)
            storage.addLayoutManager(layout)
        }

        /// The laid-out height of `text` at `width`, including the empty
        /// line after a trailing newline.
        func measure(_ text: String, font: NSFont, width: CGFloat) -> CGFloat {
            container.size = NSSize(width: max(width, 1), height: .greatestFiniteMagnitude)
            storage.setAttributedString(NSAttributedString(string: text, attributes: [.font: font]))
            layout.ensureLayout(for: container)
            return max(layout.usedRect(for: container).height, layout.extraLineFragmentUsedRect.maxY)
        }

        func textDidChange(_ notification: Notification) {
            guard let textView = notification.object as? NSTextView else { return }
            parent.text = textView.string
        }

        func textDidBeginEditing(_ notification: Notification) {
            if !parent.isFocused { parent.isFocused = true }
        }

        func textDidEndEditing(_ notification: Notification) {
            if parent.isFocused { parent.isFocused = false }
        }

        func textView(_ textView: NSTextView, doCommandBy selector: Selector) -> Bool {
            guard selector == #selector(NSResponder.insertNewline(_:)) else { return false }
            let flags = NSApp.currentEvent?.modifierFlags ?? []
            if flags.contains(.shift) || flags.contains(.option) {
                textView.insertNewlineIgnoringFieldEditor(nil)
            } else {
                parent.onSubmit()
            }
            return true
        }
    }
}
