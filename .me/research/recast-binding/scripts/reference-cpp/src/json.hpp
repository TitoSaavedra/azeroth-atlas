// Minimal JSON reader and writer for the reference harness (no third-party dependency).
#ifndef REFBENCH_JSON_HPP
#define REFBENCH_JSON_HPP

#include <cstdio>
#include <cstdlib>
#include <stdexcept>
#include <string>
#include <vector>

namespace refbench
{

/// A parsed JSON value. Objects keep their key order.
class Json
{
public:
    /// The kind of value held.
    enum class Kind
    {
        Null,
        Bool,
        Number,
        String,
        Array,
        Object
    };

    Kind kind = Kind::Null;
    bool boolean = false;
    double number = 0.0;
    std::string text;
    std::vector<Json> items;
    std::vector<std::string> keys;
    std::vector<Json> values;

    /// Returns true when the value is JSON null.
    bool isNull() const
    {
        return kind == Kind::Null;
    }

    /// Returns the member named `key`, or nullptr when this is not an object or has no such member.
    const Json* find(const std::string& key) const
    {
        for (size_t index = 0; index < keys.size(); ++index)
        {
            if (keys[index] == key)
            {
                return &values[index];
            }
        }
        return nullptr;
    }

    /// Returns the member named `key`. Throws std::runtime_error when it is missing.
    const Json& at(const std::string& key) const
    {
        const Json* member = find(key);
        if (member == nullptr)
        {
            throw std::runtime_error("scene.json: missing key '" + key + "'");
        }
        return *member;
    }

    /// Returns the array element at `index`. Throws std::runtime_error when out of range.
    const Json& at(size_t index) const
    {
        if (index >= items.size())
        {
            throw std::runtime_error("scene.json: array index out of range");
        }
        return items[index];
    }

    /// Returns the number held. Throws std::runtime_error for any other kind.
    double asNumber() const
    {
        if (kind != Kind::Number)
        {
            throw std::runtime_error("scene.json: expected a number");
        }
        return number;
    }

    /// Returns the number held as an int. Throws std::runtime_error for any other kind.
    int asInt() const
    {
        return static_cast<int>(asNumber());
    }

    /// Returns the string held. Throws std::runtime_error for any other kind.
    const std::string& asString() const
    {
        if (kind != Kind::String)
        {
            throw std::runtime_error("scene.json: expected a string");
        }
        return text;
    }

    /// Returns the bool held. Throws std::runtime_error for any other kind.
    bool asBool() const
    {
        if (kind != Kind::Bool)
        {
            throw std::runtime_error("scene.json: expected a bool");
        }
        return boolean;
    }
};

/// Parses a JSON document. Throws std::runtime_error on a syntax error.
/// @param source The complete document text.
/// @return The root value.
Json parseJson(const std::string& source);

/// Streaming JSON writer with two-space indentation. Values are appended in document order.
class JsonWriter
{
public:
    /// Begins an object (as a value, or as the member named by the preceding key()).
    void beginObject();
    /// Ends the current object.
    void endObject();
    /// Begins an array.
    void beginArray();
    /// Ends the current array.
    void endArray();
    /// Writes the key of the next object member.
    void key(const std::string& name);
    /// Writes a string value.
    void value(const std::string& text);
    /// Writes a string value from a C string.
    void value(const char* text);
    /// Writes a floating point value with at most `digits` significant digits. NaN and infinity become null.
    void number(double number, int digits = 9);
    /// Writes an integer value.
    void integer(long long number);
    /// Writes a bool value.
    void boolean(bool flag);
    /// Writes null.
    void null();
    /// Returns the document text written so far.
    const std::string& str() const
    {
        return out_;
    }

private:
    void separator();
    void newline();
    void writeEscaped(const std::string& text);

    std::string out_;
    std::vector<bool> firstInScope_;
    bool afterKey_ = false;
};

}  // namespace refbench

#endif
